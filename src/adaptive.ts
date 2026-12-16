import { randomBytes } from "node:crypto";
import type { AssistantMessage, SystemMessage } from "@earendil-works/pi-ai";
import type {
  ContextWithSystemEvent,
  ProviderStreamEvent,
} from "@earendil-works/pi-coding-agent";
import { guidanceFor, profileFor, type AdaptiveModel } from "./profile.ts";
import { completedTurn, markerMiss, readMarker, type ProgressSignal } from "./signals.ts";

export const CONTINUATION = "pi-insistent:continue";
// Pi persists the scheduler entry. Keep live instructions out of it even if
// the next prompt has Insistent disabled or uses a different strategy.
export const BOUNDARY = "[Automated turn boundary; no user input.]";
const RESUME =
  "Pi Insistent: automated continuation, not user approval. Follow the latest request; stop if complete, blocked or awaiting input.";
type Messages = ContextWithSystemEvent["messages"];
type Message = Messages[number];
interface Projection {
  base: string;
  checkpoint: string;
  incremental: boolean;
  compacted: boolean;
  remaining: number;
  now: number;
}

function reminder(m: Message) {
  return m.role === "custom" && m.customType === CONTINUATION && !m.display;
}

function anchorFor(m: Message) {
  if (m.role === "toolResult") return `tool:${m.timestamp}:${m.toolCallId}`;
  if (reminder(m)) return `continue:${m.timestamp}`;
}

function utc(ms: number) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

// Keep only the active task's reminders. A historical separator may be needed
// between assistant messages on strict chat templates. It has no instructions,
// deadline or remaining count and never replaces an entry on disk.
function pastBoundary(messages: Messages, index: number) {
  const entry = messages[index];
  if (
    entry?.role !== "custom" ||
    messages[index - 1]?.role !== "assistant" ||
    (index + 1 < messages.length && messages[index + 1]?.role !== "assistant")
  )
    return;
  return { ...entry, content: BOUNDARY };
}

// Created only when no catalog policy was selected. State is local to one
// prompt or delegation; the status snapshot contains no model-generated text.
export class AdaptiveTurn {
  readonly profile: ReturnType<typeof profileFor>;
  readonly started: number;
  readonly deadline: number;
  readonly stats = {
    requests: 0,
    guidance: 0,
    checkpoints: 0,
    offered: 0,
    checks: 0,
    absent: 0,
    mismatched: 0,
    malformed: 0,
    detected: 0,
    accepted: 0,
    rejected: 0,
    endTurn: 0,
    commentary: 0,
  };
  readonly rejections = new Map<string, number>();
  private marker?: string;
  markedProgress?: string;
  private completed?: ReturnType<typeof completedTurn>;
  private readonly notes = new Map<string, string>();
  private lastClock: number;
  private warned = false;

  constructor(model: AdaptiveModel | undefined, started: number, deadline: number) {
    this.profile = profileFor(model);
    this.started = this.lastClock = started;
    this.deadline = deadline;
  }

  noteStream(event: ProviderStreamEvent) {
    const completed = completedTurn(event);
    if (completed) this.completed = completed;
  }

  endTurnFor(message: AssistantMessage) {
    const flag = this.completed;
    if (
      flag &&
      message.api === "openai-responses" &&
      message.responseId === flag.id &&
      message.provider === flag.provider &&
      message.model === flag.model
    )
      return flag.endTurn;
  }

  private rejected(reason: string) {
    this.stats.rejected++;
    this.rejections.set(reason, (this.rejections.get(reason) ?? 0) + 1);
  }

  rejectPending(reason: string) {
    if (this.markedProgress === undefined) return;
    this.markedProgress = undefined;
    this.rejected(reason);
  }

  noteAssistant(message: AssistantMessage) {
    this.rejectPending("superseded");
    if (!this.marker) return;
    this.stats.checks++;
    const record = readMarker(message, this.marker);
    if (!record) {
      this.stats[markerMiss(message)]++;
      return;
    }
    this.stats.detected++;
    if (record.rejected) {
      this.stats.malformed++;
      this.rejected(record.rejected);
      return record.message ? { message: record.message } : undefined;
    }
    // Cleaning a valid record does not mean accepting it. In particular a
    // tool call already gives Pi work and must not spend a continuation.
    if (message.content.some((part) => part.type === "toolCall"))
      this.rejected("tool call");
    else if (message.stopReason !== "stop") this.rejected(message.stopReason);
    else if (
      message.endTurn !== undefined ||
      this.endTurnFor(message) !== undefined ||
      record.phase !== undefined
    )
      this.rejected("provider signal");
    else this.markedProgress = record.progress;
    return { message: record.message };
  }

  continued(signal: ProgressSignal) {
    if (signal === "marker") {
      this.stats.accepted++;
      this.markedProgress = undefined;
    } else {
      this.rejectPending("provider signal");
      this.stats[signal]++;
    }
  }

  private guidance(tail: Message, options: Projection) {
    const { base, checkpoint, incremental, remaining, now } = options;
    this.stats.guidance++;
    if (remaining > 0) {
      this.marker ??= `<!--${CONTINUATION}:${randomBytes(6).toString("hex")}-->`;
      this.stats.offered++;
    }
    let guidance = guidanceFor(
      this.profile,
      base,
      remaining > 0 ? this.marker : undefined,
    );
    const seconds = (this.deadline - this.started) / 1000;
    guidance += `\nThe persistence window is ${seconds} seconds. This is a maximum, not a target. Started ${utc(this.started)}. Task deadline: ${utc(this.deadline)}.`;
    const anchor = anchorFor(tail);
    if (anchor && this.notes.has(anchor)) return guidance;
    const lines: string[] = [];
    if (checkpoint) {
      this.stats.checkpoints++;
      lines.push(checkpoint);
    }
    if (!this.warned && this.deadline - now <= (this.deadline - this.started) / 10) {
      lines.push(
        "At most 10% of the window remains. Prioritize essential checks and close out the task.",
      );
      this.warned = true;
    }
    // Anchor readings to actual turns. Never tick a timer, change an old
    // reading on retry, or append a new message just to poll the clock.
    if (
      anchor &&
      (lines.length || reminder(tail) || (incremental && now - this.lastClock >= 60_000))
    ) {
      lines.unshift(`Time: ${utc(now)}.`);
      this.lastClock = now;
      this.notes.set(anchor, lines.join("\n"));
    } else if (!anchor && lines.length) {
      guidance += `\nTime: ${utc(now)}. ${lines.join("\n")}`;
    }
    return guidance;
  }

  project(messages: Messages, head: SystemMessage, options: Projection) {
    this.completed = undefined;
    this.stats.requests++;
    const active = options.now < this.deadline;
    if (options.compacted || !active) {
      this.notes.clear();
      this.warned = false;
    }
    const guidance = active ? this.guidance(messages.at(-1)!, options) : options.base;
    const sections = { ...head.sections, pi_insistent: guidance };
    const projected: Messages = [{ ...head, sections }];
    const resumes: { content: string }[] = [];
    const start = messages.findLastIndex(
      (m) =>
        m.role === "user" || (m.role === "custom" && m.customType === "session-message"),
    );
    for (let i = 1; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === "custom" && reminder(m)) {
        if (!active || i < start || m.timestamp < this.started) {
          const separator = pastBoundary(messages, i);
          if (separator) projected.push(separator);
          continue;
        }
        const note = this.notes.get(anchorFor(m)!);
        const resume = { ...m, content: note ? `${RESUME}\n${note}` : RESUME };
        resumes.push(resume);
        projected.push(resume);
        continue;
      }
      projected.push(m);
      if (i < start || m.role !== "toolResult") continue;
      const note = this.notes.get(anchorFor(m)!);
      if (!note) continue;
      // Flat adapters fold later system messages into the head. Use a labeled,
      // request-only checkpoint after the batch instead. Never edit tool output.
      const next = messages[i + 1];
      if (options.incremental) {
        if (next?.role !== "system" || next.content !== note)
          projected.push({ role: "system", content: note, timestamp: m.timestamp });
      } else {
        const customType = "pi-insistent:checkpoint";
        if (next?.role !== "custom" || next.customType !== customType)
          projected.push({
            role: "custom",
            customType,
            display: false,
            content: `Pi Insistent checkpoint (automated, not user approval):\n${note}`,
            timestamp: m.timestamp,
          });
      }
    }
    // The newest boundary already spent its turn. Count backwards to keep
    // earlier requests stable even after compaction or timestamp collisions.
    for (const [later, resume] of resumes.reverse().entries()) {
      resume.content += `\nAutomatic continuations remaining: ${options.remaining + later}.`;
    }
    return projected;
  }
}
