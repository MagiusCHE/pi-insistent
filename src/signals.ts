import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ProviderStreamEvent } from "@earendil-works/pi-coding-agent";

// These Pi adapters share processResponsesStream and its v1 signature codec.
function hasResponsePhases(api: string) {
  return (
    api === "openai-responses" ||
    api === "azure-openai-responses" ||
    api === "openai-codex-responses"
  );
}

// Keep a digest of the finalized, cleaned response. Copies may be equivalent,
// but a changed block, signal or transport identity invalidates the candidate.
// Never read reasoning, tool arguments, usage or the original request body.
export function responseKey(message: AssistantMessage) {
  const { provider, api, model, timestamp, responseId, stopReason, endTurn, content } =
    message;
  const texts = content
    .filter((c) => c.type === "text")
    .map((c) => [c.text, c.textSignature]);
  return createHash("sha256")
    .update(
      JSON.stringify([
        provider,
        api,
        model,
        message.responseModel,
        timestamp,
        responseId,
        stopReason,
        endTurn,
        content.some((c) => c.type === "toolCall"),
        texts,
      ]),
    )
    .digest("hex");
}

function phase(signature: string | undefined, adaptive: boolean): string | undefined {
  // Pi encodes Responses message phases in v1 text signatures. Other providers
  // can use opaque strings that we must neither reinterpret nor modify.
  if (typeof signature !== "string" || !signature.startsWith("{")) return;
  try {
    const value = JSON.parse(signature);
    if (value?.v === 1 && typeof value.id === "string" && (!adaptive || value.id.trim()))
      return value.phase;
  } catch {
    return;
  }
}

export type ProgressSignal = "endTurn" | "commentary" | "marker";

export function progressSignal(
  message: AssistantMessage,
  persistent: boolean,
  markedProgress?: string,
  responseEndTurn?: boolean,
): ProgressSignal | undefined {
  if (message.stopReason !== "stop" || message.content.some((c) => c.type === "toolCall"))
    return;
  // Codex Persistent uses the response-level flag, not the phase of a text item.
  if (persistent) return message.endTurn === false ? "endTurn" : undefined;
  return decide(message, markedProgress, responseEndTurn, false).signal;
}

export function decide(
  message: AssistantMessage,
  markedProgress?: string,
  responseEndTurn?: boolean,
  adaptive = true,
): { signal?: ProgressSignal; veto?: "native" | "tool" | "stop" } {
  if (message.content.some((c) => c.type === "toolCall")) return { veto: "tool" };
  if (message.stopReason !== "stop") return { veto: "stop" };
  if (message.endTurn === true || responseEndTurn === true) return { veto: "native" };
  const texts = message.content.filter((c) => c.type === "text");
  const readPhases = !adaptive || hasResponsePhases(message.api);
  const phases = texts.map((c) =>
    readPhases ? phase(c.textSignature, adaptive) : undefined,
  );
  if (phases.includes("final_answer")) return { veto: "native" };
  if (message.endTurn === false || responseEndTurn === false)
    return { signal: "endTurn" };
  if (phases.length && phases.every((p) => p === "commentary"))
    return { signal: "commentary" };
  // Other extensions can replace a message between message_end and settlement.
  if (
    markedProgress !== undefined &&
    texts.length === 1 &&
    phases[0] === undefined &&
    texts[0]!.text === markedProgress
  )
    return { signal: "marker" };
  return {};
}

const CONTROL_START = /<!--[ \t]*pi-insistent:continue\b/i;

// Check each line before trimming indentation. Reject headings and labels
// introducing examples structurally, without guessing intent from the words.
function invalidLine(line: string) {
  if (!/^ {0,3}[^\s\p{Cc}\p{Cf}]/u.test(line)) return "indentation";
  if (/[\r\u2028\u2029]|<\/?think>/i.test(line) || CONTROL_START.test(line))
    return "embedded control";
  const text = line.trim();
  if (/^(?:>|```|~~~|#{1,6}(?:\s|$))/.test(text) || /[:：](?:\*\*|__)?$/.test(text))
    return "Markdown";
}

// Called only when the exact marker was not found. Never return another
// task's marker or use a near match to trigger cleanup or continuation.
export function markerMiss(message: AssistantMessage) {
  let malformed = false;
  for (const part of message.content) {
    if (part.type !== "text" || !CONTROL_START.test(part.text)) continue;
    if (/<!--pi-insistent:continue:[a-f0-9]{12}-->/.test(part.text)) return "mismatched";
    malformed = true;
  }
  return malformed ? "malformed" : "absent";
}

export function readMarker(message: AssistantMessage, marker: string) {
  const texts = message.content.filter((part) => part.type === "text");
  const block = texts.find((part) => part.text.includes(marker));
  if (!block) return;
  if (texts.length !== 1)
    return { rejected: "multiple text blocks", detail: "multiple text blocks" } as const;
  const offset = block.text.indexOf(marker);
  const suffix = block.text.slice(offset + marker.length).trimEnd();
  const artifact =
    message.api === "openai-completions" &&
    /^[ \t]*(?:\r?\n[ \t]*)?<\/think>$/.test(suffix);
  if (suffix && !artifact) return { rejected: "format", detail: "suffix" } as const;

  const lines = block.text.slice(0, offset).split(/\r?\n/);
  const indent = lines.pop()!;
  const body = lines.filter((line) => /[^ \t]/.test(line));
  if (!/^ {0,3}$/.test(indent))
    return { rejected: "format", detail: "indentation" } as const;
  if (!body.length || body.length > 3)
    return { rejected: "format", detail: "lines" } as const;
  for (const line of body) {
    const detail = invalidLine(line);
    if (detail) return { rejected: "format", detail } as const;
  }

  // Settlement fingerprints this same full update. Ignore blank separators,
  // line-ending differences and incidental padding, not changes to any line.
  const progress = body.map((line) => line.trim()).join("\n");
  const content = message.content.map((part) =>
    part === block ? { ...block, text: progress } : part,
  );
  const cleaned = { ...message, content };
  // Leading blank lines are cleanup-only, even for an otherwise valid record.
  if (body[0] !== lines[0])
    return { rejected: "format", detail: "leading blank", message: cleaned } as const;
  return { message: cleaned, progress };
}

// Pi 1.10 forwards phases but not the optional response-level end_turn on
// generic Responses. Observe just the completed envelope; never record data
// from the stream or manufacture a field on Pi's message.
export function completedTurn(event: ProviderStreamEvent) {
  if (event.api !== "openai-responses") return;
  const data = event.data as {
    type?: unknown;
    response?: { status?: unknown; id?: unknown; end_turn?: unknown };
  } | null;
  if (data?.type !== "response.completed") return;
  const response = data.response;
  if (
    response?.status !== "completed" ||
    typeof response.id !== "string" ||
    !response.id.trim() ||
    typeof response.end_turn !== "boolean"
  )
    return;
  return {
    id: response.id,
    endTurn: response.end_turn,
    provider: event.provider,
    model: event.model,
  };
}

// A response ID is scoped to one attempt. A later completion must never
// overwrite a contrary flag, even when both envelopes use the same ID.
export class ResponseEvidence {
  private created = false;
  private id?: string;
  // undefined before the terminal event, null for a completion without a flag.
  private completed?: ReturnType<typeof completedTurn> | null;
  private conflict = false;

  observe(event: ProviderStreamEvent) {
    if (event.api !== "openai-responses") return;
    const data = event.data as {
      type?: unknown;
      response?: { id?: unknown; status?: unknown };
    } | null;
    if (data?.type === "response.incomplete" || data?.type === "response.failed") {
      this.conflict = true;
      return;
    }
    if (data?.type !== "response.created" && data?.type !== "response.completed") return;
    const id = data.response?.id;
    // Providers that never issue IDs can still use an explicit marker. Once
    // an ID is available it must survive both the stream and normalization.
    if (this.id && this.id !== id) this.conflict = true;
    if (typeof id === "string" && id.trim()) this.id = id;
    if (data.type === "response.created") {
      if (this.completed !== undefined || this.created) this.conflict = true;
      this.created = true;
      return;
    }
    const next = completedTurn(event) ?? null;
    const prior = this.completed;
    const status = data.response?.status;
    if (
      (status !== undefined && status !== "completed") ||
      (prior !== undefined &&
        (!prior ||
          !next ||
          prior.id !== next.id ||
          prior.endTurn !== next.endTurn ||
          prior.provider !== next.provider ||
          prior.model !== next.model))
    )
      this.conflict = true;
    this.completed = next;
  }

  forReply(message: AssistantMessage) {
    const flag = this.completed;
    if (this.conflict) return "conflict";
    if (this.id && this.id !== message.responseId) return "unmatched";
    if (!flag) return;
    if (
      message.api !== "openai-responses" ||
      message.responseId !== flag.id ||
      message.provider !== flag.provider ||
      message.model !== flag.model
    )
      return "unmatched";
    return flag.endTurn;
  }
}

interface StrataWarnings {
  id?: unknown;
  strata_rejected_tool_calls?: unknown;
  strata_unread_tool_markup?: unknown;
}

// Chat carries warnings on its final chunk, Responses on the terminal envelope.
// Retain only presence flags, never rejected calls or their arguments.
export class StrataEvidence {
  id?: string;
  rejected = false;
  unread = false;
  foreign = false;

  observe(event: ProviderStreamEvent) {
    if (event.api === "openai-responses") {
      const data = event.data as {
        type?: unknown;
        response?: StrataWarnings & { status?: unknown };
      } | null;
      const response = data?.response;
      if (
        (response?.status === "completed" || response?.status === "incomplete") &&
        data?.type === `response.${response.status}`
      )
        this.record(response);
      return;
    }
    if (event.api !== "openai-completions") return;
    const data = event.data as
      | (StrataWarnings & {
          choices?: { index?: unknown; finish_reason?: unknown }[];
        })
      | null;
    if (typeof data?.id !== "string" || !data.id) return;
    // Pi keeps the first nonempty chunk ID, including before a finish reason.
    this.id ??= data.id;
    const choice = data.choices?.[0];
    if (choice?.index === 0 && choice.finish_reason) this.record(data);
  }

  private record(data: StrataWarnings) {
    if (typeof data.id !== "string" || !data.id.trim()) return;
    this.id ??= data.id;
    const calls = data.strata_rejected_tool_calls;
    const markup = data.strata_unread_tool_markup;
    const rejected = Array.isArray(calls) && calls.length > 0;
    const unread = !!markup && typeof markup === "object" && !Array.isArray(markup);
    if (data.id !== this.id) {
      this.foreign ||= rejected || unread;
      return;
    }
    this.rejected ||= rejected;
    this.unread ||= unread;
  }
}
