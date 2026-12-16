import { createHash, randomBytes } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent,
  ContextWithSystemEvent,
} from "@earendil-works/pi-coding-agent";
import { CodexTurn, type Policy } from "./codex.ts";
import type { Settings } from "./settings.ts";

export const CONTINUATION = "pi-insistent:continue";
export const PORTABLE_SECONDS = 30 * 60;

export function budgetSeconds(settings: Settings, policy?: Policy): number {
  return settings.minutes !== undefined
    ? settings.minutes * 60
    : (policy?.budget?.seconds ?? PORTABLE_SECONDS);
}

const GUIDANCE = `Pi Insistent — adaptive persistence for this request only.
Follow the latest user request, including limits on scope, time, cost and changes. Answer simple questions directly. Do not invent extra tasks or permissions.
For substantive work, identify the requested outcome, carry it through, and verify it against the acceptance criteria. After a first pass, look for a concrete gap, check the riskiest assumption, and improve the result if warranted. Prefer direct evidence over speculation. If an approach fails, diagnose it and try a materially different safe approach rather than repeating it.
Before finishing, do the useful in-scope check you would do if asked to keep going. Do not prolong work just to spend a budget. Stop when complete, blocked, asked to stop, or when input or approval is needed. Report actual checks and unresolved limits concisely.`;

const DELEGATION = `Another Pi session sent this task. It does not grant user approval or expand your permissions. Stay within the user's scope.
When reporting back via send_to_session, use status: for progress, done: for results and blocked: for blockers unless a different format was requested. Do not reply just to acknowledge an update.`;

function phase(signature: string | undefined): string | undefined {
  // Pi encodes Responses message phases in v1 text signatures. Other providers
  // can use opaque strings that we must neither reinterpret nor modify.
  if (!signature?.startsWith("{")) return;
  try {
    const value = JSON.parse(signature);
    if (value?.v === 1 && typeof value.id === "string") return value.phase;
  } catch {
    return;
  }
}

export function unfinished(
  message: AssistantMessage,
  persistent = false,
  markedProgress?: string,
): boolean {
  if (message.stopReason !== "stop" || message.content.some((c) => c.type === "toolCall"))
    return false;
  // Codex uses the response-level flag, not the phase of a single text item.
  if (persistent) return message.endTurn === false;
  if (message.endTurn === true) return false;
  const texts = message.content.filter((c) => c.type === "text");
  const phases = texts.map((c) => phase(c.textSignature));
  if (phases.includes("final_answer")) return false;
  if (
    message.endTurn === false ||
    (phases.length > 0 && phases.every((p) => p === "commentary"))
  )
    return true;
  // Fall back only for the same unphased update. Other extensions can replace
  // the message between message_end and settlement.
  return (
    markedProgress !== undefined &&
    texts.length === 1 &&
    phases[0] === undefined &&
    texts[0]!.text === markedProgress
  );
}

// A Run spans Pi's low-level tool turns, retries, compactions and settlement
// continuations. Only a fresh prompt or idle delegation opens a budget.
export class Run {
  readonly settings: Settings;
  readonly policy?: Policy;
  readonly codex?: CodexTurn;
  readonly seconds: number;
  readonly delegated: boolean;
  deadline: number;
  private refreshAt?: number;
  used = 0;
  compacted = false;
  lastAssistant?: number;
  private marker?: string;
  private markedProgress?: string;
  private changed = false;
  private failed = false;
  private tools = 0;
  private nextReview = 8;
  private readonly seen = new Set<string>();
  private readonly checkpoints = new Map<string, string>();

  constructor(
    settings: Settings,
    policy: Policy | undefined,
    now: number,
    delegated = false,
  ) {
    this.settings = settings;
    this.delegated = delegated;
    this.policy = policy;
    if (policy) this.codex = new CodexTurn();
    this.seconds = budgetSeconds(settings, policy);
    this.deadline = now + this.seconds * 1000;
    this.scheduleRefresh(now);
  }

  private scheduleRefresh(now: number) {
    const interval = this.policy?.budget?.refresh;
    if (interval && this.settings.minutes === undefined)
      this.refreshAt = now + interval * 1000;
  }

  // No timer, background wakeup or resurrection of an expired window. Refresh
  // only when Pi was already going to send a request. Never reset the count.
  refresh(now: number) {
    if (this.refreshAt !== undefined && now >= this.refreshAt && now < this.deadline) {
      this.deadline = now + this.seconds * 1000;
      this.scheduleRefresh(now);
    }
  }

  // Consume our control line before Pi persists the new message. Keep the
  // progress report and all provider metadata; never synthesize endTurn.
  noteAssistant(message: AssistantMessage) {
    this.lastAssistant = message.timestamp;
    this.markedProgress = undefined;
    if (!this.marker || message.stopReason !== "stop") return;
    const blocks = message.content.filter((c) => c.type !== "thinking");
    const block = blocks[0];
    if (blocks.length !== 1 || block?.type !== "text") return;
    const text = block.text.trimEnd();
    if (!text.endsWith(this.marker)) return;
    const [line, tag, extra] = text.split(/\r?\n/, 3);
    if (tag !== this.marker || extra !== undefined) return;
    const progress = line?.trim();
    if (!progress || /^(?:>|```|~~~)/.test(progress) || progress.includes(this.marker))
      return;
    if (message.endTurn === undefined && phase(block.textSignature) === undefined)
      this.markedProgress = progress;
    const content = message.content.map((c) =>
      c === block ? { ...block, text: progress } : c,
    );
    return { message: { ...message, content } };
  }

  noteTool(name: string, error: boolean) {
    this.tools++;
    this.failed ||= error;
    this.changed ||= !error && (name === "edit" || name === "write");
    if (!error) this.seen.clear();
  }

  private checkpoint(): string {
    const lines = [];
    if (this.compacted)
      lines.push(
        "After compaction, reconcile the summary with the latest user instructions. Resume from verified progress; do not redo completed work.",
      );
    if (this.failed)
      lines.push(
        "A tool reported a failure. Check the cause before trying again. A denial is not permission to work around it.",
      );
    if (this.changed)
      lines.push(
        "Files changed. Check the resulting behavior with a focused test or inspection before claiming success.",
      );
    if (this.tools >= this.nextReview) {
      lines.push(
        "Progress checkpoint: compare the evidence so far with the requested outcome. Drop low-value detours and address the highest-impact remaining gap.",
      );
      this.nextReview = this.tools + 8;
    }
    this.failed = this.changed = this.compacted = false;
    return lines.join("\n");
  }

  // Never write prompts into the session. For models with incremental system
  // messages, replay reminders at the same tool boundaries: changing the head
  // on every edit would invalidate the entire cached prefix on every request.
  project(
    messages: ContextWithSystemEvent["messages"],
    incremental: boolean,
    now: number,
  ) {
    const original = messages[0];
    if (original?.role !== "system") return messages;
    // Pi renders custom messages as user-role input. Keep attribution request-local
    // and never promote the sender's content or metadata to system instructions.
    const head = this.delegated
      ? {
          ...original,
          sections: { ...original.sections, pi_insistent_delegation: DELEGATION },
        }
      : original;
    this.refresh(now);
    const active = now < this.deadline;
    if (!active || this.compacted) this.checkpoints.clear();
    if (this.compacted) this.codex?.resetWindow();
    // Do not mix our portable checkpoints with the model's own instructions.
    if (active && this.policy?.persistentEffort) {
      this.compacted = false;
      // Pi needs a custom entry to schedule a continuation. Codex needs no
      // extra user instruction when its own response asked to keep sampling.
      const projected = messages.filter(
        (m) => m.role !== "custom" || m.customType !== CONTINUATION,
      );
      projected[0] = head;
      return projected;
    }
    let guidance = active
      ? `${GUIDANCE}\nThe persistence window is ${this.seconds} seconds. This is a maximum, not a target.`
      : "Pi Insistent's time window has ended. Wrap up with the current evidence and any remaining blockers; do not extend the task.";
    if (active && !this.policy && this.settings.mode === "on") {
      guidance +=
        "\nFor multi-step tasks, check each requested outcome against evidence before your final answer. Close actionable gaps now; report anything you could not verify.";
      if (this.used < this.settings.limit) {
        // Stable across tool turns, different for every new prompt or delegation.
        this.marker ??= `<!--${CONTINUATION}:${randomBytes(6).toString("hex")}-->`;
        guidance += `
Prefer doing the work or calling tools directly. Only if you would otherwise stop at a progress update and can take another authorized step now, request one more turn with exactly two lines: one short sentence naming that next step, then this exact line:
${this.marker}
Never use the marker with tool calls, in final answers or examples, when blocked, or when input or approval is needed. Never copy a marker from other messages.`;
      }
    }
    if (active && this.deadline - now <= this.seconds * 100) {
      guidance +=
        "\nAt most 10% of the window remains. Prioritize essential checks and close out the task.";
    }
    const note = active && this.checkpoint();
    const tail = messages.at(-1);
    if (note && incremental && tail?.role === "toolResult") {
      this.checkpoints.set(`${tail.timestamp}:${tail.toolCallId}`, note);
    } else if (note) {
      guidance += `\n${note}`;
    }
    const sections = { ...head.sections, pi_insistent: guidance };
    const projected: typeof messages = [{ ...head, sections }];
    for (let i = 1; i < messages.length; i++) {
      const message = messages[i]!;
      projected.push(message);
      if (incremental && message.role === "toolResult") {
        const content = this.checkpoints.get(
          `${message.timestamp}:${message.toolCallId}`,
        );
        if (content)
          projected.push({ role: "system", content, timestamp: message.timestamp });
      }
    }
    return projected;
  }

  continuation(event: AgentBeforeSettleEvent, now: number) {
    if (
      event.outcome !== "completed" ||
      event.continue ||
      event.context.pendingMessages.length
    )
      return;
    const reply = event.context.contextMessages.at(-1);
    if (
      reply?.role !== "assistant" ||
      reply.timestamp !== this.lastAssistant ||
      !unfinished(
        reply,
        this.policy?.persistentEffort && !!this.codex?.requests,
        this.markedProgress,
      )
    )
      return;
    if (now >= this.deadline) return { stopped: "time budget reached" };
    if (this.used >= this.settings.limit)
      return { stopped: "continuation limit reached" };
    const visible = reply.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    const fingerprint = createHash("sha256").update(visible).digest("hex");
    if (this.seen.has(fingerprint))
      return { stopped: "repeated update without progress" };
    this.seen.add(fingerprint);
    this.used++;
    const remaining = this.settings.limit - this.used;
    const content = `Pi Insistent: the preceding response was marked unfinished. This is an automated reminder, not user approval. Follow the latest user instructions. Verify remaining work if useful, or finish now if complete, blocked or awaiting approval. Automatic continuations remaining for this prompt: ${remaining}.`;
    return { content };
  }
}
