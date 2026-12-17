import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent,
  ContextWithSystemEvent,
} from "@earendil-works/pi-coding-agent";
import { AdaptiveTurn } from "./adaptive.ts";
import { BOUNDARY, CONTINUATION } from "./resume.ts";
import { CodexTurn, type Policy } from "./codex.ts";
import type { AdaptiveModel } from "./profile.ts";
import type { Settings } from "./settings.ts";
import { progressSignal } from "./signals.ts";

export { CONTINUATION };
type Continuation =
  { content: string; stopped?: never } | { stopped: string; content?: never };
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

export function unfinished(
  message: AssistantMessage,
  persistent = false,
  markedProgress?: string,
): boolean {
  return progressSignal(message, persistent, markedProgress) !== undefined;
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
  readonly adaptive?: AdaptiveTurn;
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
    model?: AdaptiveModel,
  ) {
    this.settings = settings;
    this.delegated = delegated;
    this.policy = policy;
    if (policy) this.codex = new CodexTurn();
    this.seconds = budgetSeconds(settings, policy);
    this.deadline = now + this.seconds * 1000;
    if (!policy && settings.mode === "on")
      this.adaptive = new AdaptiveTurn(model, now, this.deadline, settings.limit);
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

  noteAssistant(message: AssistantMessage) {
    this.lastAssistant = message.timestamp;
    return this.adaptive?.noteAssistant(message);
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
    const expired =
      "Pi Insistent's time window has ended. Wrap up with the current evidence and any remaining blockers; do not extend the task.";
    if (this.adaptive) {
      const compacted = this.compacted;
      const checkpoint = active ? this.checkpoint() : "";
      this.compacted = false;
      return this.adaptive.project(messages, head, {
        base: active ? GUIDANCE : expired,
        checkpoint,
        incremental,
        compacted,
        remaining: this.settings.limit - this.used,
        now,
      });
    }
    let guidance = active
      ? `${GUIDANCE}\nThe persistence window is ${this.seconds} seconds. This is a maximum, not a target.`
      : expired;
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

  private stop(stopped: string) {
    this.adaptive?.rejectPending(stopped);
    return { stopped };
  }

  continuation(
    event: AgentBeforeSettleEvent,
    now: number,
    parentId: string | null = null,
  ): Continuation | undefined {
    if (
      event.outcome !== "completed" ||
      event.continue ||
      event.context.pendingMessages.length
    ) {
      this.adaptive?.rejectPending(
        event.outcome !== "completed"
          ? event.outcome
          : event.continue
            ? "another continuation"
            : "pending messages",
      );
      return;
    }
    const reply = event.context.contextMessages.at(-1);
    if (reply?.role !== "assistant" || reply.timestamp !== this.lastAssistant) {
      this.adaptive?.rejectPending("response replaced");
      return;
    }
    const signal = this.adaptive
      ? this.adaptive.signalFor(reply)
      : progressSignal(reply, !!this.policy?.persistentEffort && !!this.codex?.requests);
    if (!signal) {
      this.adaptive?.rejectPending("replaced or final");
      return;
    }
    if (now >= this.deadline) return this.stop("time budget reached");
    if (this.used >= this.settings.limit) return this.stop("continuation limit reached");
    const visible = reply.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    const fingerprint = createHash("sha256").update(visible).digest("hex");
    if (this.seen.has(fingerprint)) return this.stop("repeated update without progress");
    this.seen.add(fingerprint);
    this.used++;
    const remaining = this.settings.limit - this.used;
    if (this.adaptive) {
      this.adaptive.propose(signal, remaining, parentId);
      return { content: BOUNDARY };
    }
    const content = `Pi Insistent: the preceding response was marked unfinished. This is an automated reminder, not user approval. Follow the latest user instructions. Verify remaining work if useful, or finish now if complete, blocked or awaiting approval. Automatic continuations remaining for this prompt: ${remaining}.`;
    return { content };
  }
}
