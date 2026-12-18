import { createHash, randomBytes } from "node:crypto";
import type { AssistantMessage, SystemMessage } from "@earendil-works/pi-ai";
import type {
  ContextWithSystemEvent,
  ProviderStreamEvent,
} from "@earendil-works/pi-coding-agent";
import {
  guidanceFor,
  hasStrataDiagnostics,
  profileFor,
  type AdaptiveModel,
} from "./profile.ts";
import { BOUNDARY, CONTINUATION, Resumes } from "./resume.ts";
import { DEFAULTS } from "./settings.ts";
import {
  decide,
  markerMiss,
  readMarker,
  ResponseEvidence,
  responseKey,
  StrataEvidence,
  type ProgressSignal,
} from "./signals.ts";

export { BOUNDARY, CONTINUATION };

const RESUME =
  "Pi Insistent: automated continuation, not user approval. Follow the latest request; stop if complete, blocked or awaiting input.";
const CHECKPOINT = "pi-insistent:checkpoint";
const CHECKPOINT_LABEL = "Pi Insistent checkpoint (automated, not user approval):\n";
// Some Strata adapters return a rejected call as text without the warning.
// Check only a standalone block in the normalized 1–3 progress lines.
const STRATA_TOOL_BLOCK =
  /^<tool_call>\s*<function=[^<>\s]+>.*?<\/function>\s*<\/tool_call>$/ms;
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

function anchorFor(m: Message, remaining?: number) {
  if (m.role === "toolResult") return `tool:${m.timestamp}:${m.toolCallId}`;
  if (remaining !== undefined) return `continue:${remaining}`;
}

// An earlier context handler can replace the summary without changing either
// its timestamp or the retained tool result. Keep no copy of the summary.
function summaryKey(messages: Messages) {
  const summaries = messages.filter((m) => m.role === "compactionSummary");
  const summary = summaries[0];
  // An absent summary is stable. An ambiguous one cannot identify a retry.
  if (!summary) return;
  if (
    summaries.length !== 1 ||
    typeof summary.summary !== "string" ||
    !Number.isFinite(summary.timestamp) ||
    !Number.isFinite(summary.tokensBefore)
  )
    return null;
  // Preserve JS code units, including a surrogate cut in half by truncation.
  const hash = createHash("sha256").update(summary.summary, "utf16le").digest("hex");
  return `${summary.timestamp}:${summary.tokensBefore}:${hash}`;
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
  readonly strataDiagnostics: boolean;
  readonly started: number;
  readonly deadline: number;
  readonly limit: number;
  readonly stats = {
    requests: 0,
    guidance: 0,
    checkpoints: 0,
    offered: 0,
    checks: 0,
    absent: 0,
    mismatched: 0,
    malformed: 0,
    notOffered: 0,
    syntax: 0,
    nativeVeto: 0,
    tool: 0,
    replaced: 0,
    unmatched: 0,
    strataRejected: 0,
    strataUnread: 0,
    detected: 0,
    accepted: 0,
    rejected: 0,
    endTurn: 0,
    commentary: 0,
  };
  readonly rejections = new Map<string, number>();
  readonly formats = new Map<string, number>();
  readonly resumes = new Resumes();
  private marker?: string;
  private offering = false;
  private readonly target?: AdaptiveModel;
  private generation = 0;
  private candidate?: { generation: number; key: string; signal: ProgressSignal };
  private evidence?: ResponseEvidence;
  private diagnostic?: StrataEvidence;
  private notes = new Map<string, string>();
  private readonly retired: ReadonlyMap<string, string>[] = [];
  private retry?: { key: string; suffix: string };
  private compaction?: { key: ReturnType<typeof summaryKey>; anchor?: string };
  private lastClock: number;
  private warned = false;

  constructor(
    model: AdaptiveModel | undefined,
    started: number,
    deadline: number,
    limit = DEFAULTS.limit,
  ) {
    this.limit = limit;
    this.profile = profileFor(model);
    this.strataDiagnostics = hasStrataDiagnostics(model);
    if (model) this.target = { provider: model.provider, api: model.api, id: model.id };
    this.started = this.lastClock = started;
    this.deadline = deadline;
  }

  startAttempt() {
    this.rejectPending("superseded");
    this.evidence = undefined;
    this.diagnostic = undefined;
  }

  noteStream(event: ProviderStreamEvent) {
    if (event.api === "openai-responses")
      (this.evidence ??= new ResponseEvidence()).observe(event);
    if (this.strataDiagnostics) (this.diagnostic ??= new StrataEvidence()).observe(event);
  }

  signalFor(reply: AssistantMessage) {
    const candidate = this.candidate;
    if (!candidate) return;
    if (
      candidate.generation !== this.generation ||
      candidate.key !== responseKey(reply)
    ) {
      this.rejectPending("response replaced");
      return;
    }
    return candidate.signal;
  }

  private rejected(reason: string) {
    this.stats.rejected++;
    this.rejections.set(reason, (this.rejections.get(reason) ?? 0) + 1);
  }

  rejectPending(reason: string) {
    if (this.candidate && reason === "response replaced") this.stats.replaced++;
    if (this.candidate?.signal === "marker") this.rejected(reason);
    this.candidate = undefined;
  }

  private markerRecord(message: AssistantMessage) {
    if (!this.offering) this.stats.notOffered++;
    if (!this.marker) return;
    this.stats.checks++;
    const record = readMarker(message, this.marker);
    if (!record) {
      const miss = markerMiss(message);
      this.stats[miss]++;
      if (miss === "malformed") this.stats.syntax++;
      return;
    }
    this.stats.detected++;
    if (record.rejected) {
      this.stats.malformed++;
      this.formats.set(record.detail, (this.formats.get(record.detail) ?? 0) + 1);
      this.rejected(record.rejected);
    }
    return record;
  }

  noteAssistant(message: AssistantMessage) {
    this.rejectPending("superseded");
    this.generation++;
    if (message.stopReason !== "error") {
      this.retry = undefined;
      if (!this.compaction?.anchor) this.compaction = undefined;
      this.retired.length = 0;
    }
    const record = this.markerRecord(message);
    const reply = record?.message ?? message;
    const diagnostic = this.diagnostic;
    const flag =
      diagnostic?.id && diagnostic.id !== reply.responseId
        ? "unmatched"
        : this.evidence?.forReply(reply);
    this.evidence = undefined;
    this.diagnostic = undefined;
    const target = this.target;
    const replaced =
      target &&
      (reply.provider !== target.provider ||
        reply.api !== target.api ||
        reply.model !== target.id);
    if (!replaced && reply.stopReason !== "error" && reply.stopReason !== "aborted")
      this.resumes.reply();
    const { signal, veto } =
      replaced || typeof flag === "string" ? {} : decide(reply, record?.progress, flag);
    if (diagnostic && !replaced && diagnostic.id === reply.responseId) {
      if (diagnostic.rejected) this.stats.strataRejected++;
      if (diagnostic.unread) this.stats.strataUnread++;
      // Responses can report the same ID conflict through both observers.
      if (diagnostic.foreign && typeof flag !== "string") this.stats.unmatched++;
    }
    if (replaced) this.stats.replaced++;
    else if (typeof flag === "string") this.stats.unmatched++;
    else if (veto === "native") this.stats.nativeVeto++;
    else if (veto === "tool") this.stats.tool++;
    if (signal === "marker" && (diagnostic?.rejected || diagnostic?.unread))
      this.rejected("Strata tool signal");
    else if (
      signal === "marker" &&
      this.strataDiagnostics &&
      record?.progress &&
      STRATA_TOOL_BLOCK.test(record.progress)
    )
      this.rejected("Strata tool block");
    else if (signal)
      this.candidate = { generation: this.generation, key: responseKey(reply), signal };
    // Cleaning a control line is independent of permission to resume.
    if (record?.progress && signal !== "marker") {
      if (veto === "tool") this.rejected("tool call");
      else if (message.stopReason !== "stop") this.rejected(message.stopReason);
      else this.rejected(replaced ? "response replaced" : "provider signal");
    }
    if (record?.message) return { message: record.message };
  }

  propose(signal: ProgressSignal, remaining: number, parentId: string | null) {
    this.resumes.propose(this.candidate!.key, remaining, parentId);
    this.candidate = undefined;
    if (signal === "marker") this.stats.accepted++;
    else this.stats[signal]++;
  }

  private retryKey(messages: Messages, anchor?: string) {
    if (anchor || messages.length === 1) return anchor;
    let tail = messages.at(-1)!;
    // On a summary retry, look past refreshed system updates. A retained
    // tool and its projected checkpoint identify the same request.
    if (this.compaction?.key && tail.role === "system") {
      const index = messages.findLastIndex((m) => m.role !== "system");
      const retained = this.anchorAt(messages, index);
      if (retained) return retained;
      tail = messages[index]!;
    }
    return `head:${tail.role}:${tail.timestamp}`;
  }

  private guidance(messages: Messages, options: Projection, anchor?: string) {
    const tail = messages.at(-1)!;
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
    if (anchor && this.notes.has(anchor)) return guidance;
    const key = this.retryKey(messages, anchor);
    if (key && !checkpoint && this.retry?.key === key)
      return guidance + this.retry.suffix;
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
    }
    // Freeze even the absence of a clock note. A provider retry can cross
    // the warning threshold before the next genuine tool boundary.
    const suffix =
      !anchor && lines.length ? `\nTime: ${utc(now)}. ${lines.join("\n")}` : "";
    this.retry = key ? { key, suffix } : undefined;
    return guidance + suffix;
  }

  private anchorAt(messages: Messages, index: number) {
    const entry = messages[index]!;
    return (
      anchorFor(entry, this.resumes.at(messages, index)?.remaining) ??
      this.checkpointAnchor(
        entry,
        messages.findLast((m, i) => i < index && m.role !== "system"),
      )
    );
  }

  private checkpointAnchor(
    entry: Message,
    previous?: Message,
    notes: ReadonlyMap<string, string> = this.notes,
  ) {
    if (previous?.role !== "toolResult" || entry.timestamp !== previous.timestamp) return;
    const anchor = anchorFor(previous)!;
    const note = notes.get(anchor);
    if (!note) return;
    if (entry.role === "system" && entry.content === note) return anchor;
    if (
      entry.role === "custom" &&
      entry.customType === CHECKPOINT &&
      entry.display === false &&
      entry.details === undefined &&
      entry.content === CHECKPOINT_LABEL + note
    )
      return anchor;
  }

  // Another handler can insert system updates between a result and our note.
  // Look past those updates only, without moving the note or any tool changes.
  private displacedCheckpoint(messages: Messages, toolIndex: number) {
    let i = toolIndex + 1;
    while (messages[i]?.role === "system") {
      const next = messages[++i];
      if (next && this.checkpointAnchor(next, messages[toolIndex])) return true;
    }
    return false;
  }

  project(messages: Messages, head: SystemMessage, options: Projection) {
    this.startAttempt();
    this.resumes.project(messages);
    this.stats.requests++;
    const active = options.now < this.deadline;
    this.offering = active && options.remaining > 0;
    const summary =
      active && (options.compacted || this.compaction) ? summaryKey(messages) : undefined;
    if (options.compacted || !active) {
      if (this.notes.size) {
        this.retired.push(this.notes);
        this.notes = new Map();
      }
      this.retry = undefined;
      this.compaction = undefined;
      this.warned = false;
    } else if (this.compaction && (summary === null || this.compaction.key !== summary)) {
      // Other batches may already have their own reminders. Keep those.
      const { anchor } = this.compaction;
      if (anchor) {
        const note = this.notes.get(anchor);
        if (note) this.retired.push(new Map([[anchor, note]]));
        this.notes.delete(anchor);
      } else this.retry = undefined;
      this.compaction = undefined;
    }
    // A retry can reuse either side of a compaction, even after expiry.
    // Recognize both sets of exact checkpoints until a reply arrives.
    if (this.retired.length) {
      let prior: Message | undefined;
      messages = messages.flatMap((m) => {
        const previous = prior;
        if (m.role !== "system") prior = m;
        if (!this.retired.some((notes) => this.checkpointAnchor(m, previous, notes)))
          return [m];
        // Retire only our text. Another handler may have attached tool or
        // prompt changes to this same system message.
        if (m.role === "system" && (m.toolsAdded || m.toolsRemoved || m.sections))
          return [{ ...m, content: "" }];
        return [];
      });
    }
    // Re-projecting a context that already contains our checkpoint must
    // address the same tool batch, including on a late retry.
    const anchor = this.anchorAt(messages, messages.length - 1);
    if (options.compacted && active) this.compaction = { key: summary, anchor };
    const guidance = active ? this.guidance(messages, options, anchor) : options.base;
    const sections = { ...head.sections, pi_insistent: guidance };
    const projected: Messages = [{ ...head, sections }];
    const start = messages.findLastIndex(
      (m) =>
        m.role === "user" || (m.role === "custom" && m.customType === "session-message"),
    );
    for (let i = 1; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === "custom" && reminder(m)) {
        const resume = this.resumes.at(messages, i);
        if (!active || i < start || m.timestamp < this.started || !resume) {
          const separator = pastBoundary(messages, i);
          if (separator) projected.push(separator);
          continue;
        }
        const note = this.notes.get(anchorFor(m, resume.remaining)!);
        const content = note ? `${RESUME}\n${note}` : RESUME;
        resume.reminder = `${content}\nAutomatic continuations remaining: ${resume.remaining}.`;
        projected.push({ ...m, content: resume.reminder });
        continue;
      }
      projected.push(m);
      if (i < start || m.role !== "toolResult") continue;
      const note = this.notes.get(anchorFor(m)!);
      if (!note || this.displacedCheckpoint(messages, i)) continue;
      // Flat adapters fold later system messages into the head. Use a labeled,
      // request-only checkpoint after the batch instead. Never edit tool output.
      const next = messages[i + 1];
      if (options.incremental) {
        if (next?.role !== "system" || next.content !== note)
          projected.push({ role: "system", content: note, timestamp: m.timestamp });
      } else {
        if (next?.role !== "custom" || next.customType !== CHECKPOINT)
          projected.push({
            role: "custom",
            customType: CHECKPOINT,
            display: false,
            content: CHECKPOINT_LABEL + note,
            timestamp: m.timestamp,
          });
      }
    }
    return projected;
  }
}
