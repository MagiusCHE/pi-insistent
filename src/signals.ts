import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ProviderStreamEvent } from "@earendil-works/pi-coding-agent";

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
  if (message.endTurn === true || responseEndTurn === true) return;
  const texts = message.content.filter((c) => c.type === "text");
  const phases = texts.map((c) => phase(c.textSignature));
  if (phases.includes("final_answer")) return;
  if (message.endTurn === false || responseEndTurn === false) return "endTurn";
  if (phases.length && phases.every((p) => p === "commentary")) return "commentary";
  // Other extensions can replace a message between message_end and settlement.
  if (
    markedProgress !== undefined &&
    texts.length === 1 &&
    phases[0] === undefined &&
    texts[0]!.text === markedProgress
  )
    return "marker";
}

const CONTROL_START = /<!--[ \t]*pi-insistent:continue\b/i;

// Check each line before trimming indentation. Reject headings and labels
// introducing examples structurally, without guessing intent from the words.
function plainProgress(line: string) {
  if (!/^ {0,3}[^\s\p{Cc}\p{Cf}]/u.test(line)) return false;
  if (/[\r\u2028\u2029]|<\/?think>/i.test(line) || CONTROL_START.test(line)) return false;
  const text = line.trim();
  return !/^(?:>|```|~~~|#{1,6}(?:\s|$))/.test(text) && !/[:：](?:\*\*|__)?$/.test(text);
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
  if (texts.length !== 1) return { rejected: "multiple text blocks" } as const;
  const offset = block.text.indexOf(marker);
  const suffix = block.text.slice(offset + marker.length).trimEnd();
  const artifact =
    message.api === "openai-completions" &&
    /^[ \t]*(?:\r?\n[ \t]*)?<\/think>$/.test(suffix);
  if (suffix && !artifact) return { rejected: "format" } as const;

  const lines = block.text.slice(0, offset).split(/\r?\n/);
  const indent = lines.pop()!;
  const body = lines.filter((line) => /[^ \t]/.test(line));
  if (
    !/^ {0,3}$/.test(indent) ||
    !body.length ||
    body.length > 3 ||
    !body.every(plainProgress)
  )
    return { rejected: "format" } as const;

  // Settlement fingerprints this same full update. Ignore blank separators,
  // line-ending differences and incidental padding, not changes to any line.
  const progress = body.map((line) => line.trim()).join("\n");
  const content = message.content.map((part) =>
    part === block ? { ...block, text: progress } : part,
  );
  const cleaned = { ...message, content };
  // Leading blank lines are cleanup-only, even for an otherwise valid record.
  if (body[0] !== lines[0]) return { rejected: "format", message: cleaned } as const;
  return { message: cleaned, progress, phase: phase(block.textSignature) };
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
