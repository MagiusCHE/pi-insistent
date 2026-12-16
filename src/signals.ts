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

// A control record is one progress line and one task-specific control line.
// A single orphan closing tag was observed on Chat Completions. Never strip
// arbitrary tags, Markdown examples, tool arguments or reasoning blocks.
export function readMarker(message: AssistantMessage, marker: string) {
  const texts = message.content.filter((part) => part.type === "text");
  const block = texts.find((part) => part.text.includes(marker));
  if (!block) return;
  if (texts.length !== 1) return { rejected: "multiple text blocks" } as const;
  const [line = "", tag = "", suffix, extra] = block.text.trimEnd().split(/\r?\n/, 4);
  const progress = line.trim();
  const control = tag.trim();
  const exact = control === marker && suffix === undefined;
  const artifact =
    message.api === "openai-completions" &&
    ((control === marker && suffix?.trim() === "</think>") ||
      (suffix === undefined &&
        control.endsWith("</think>") &&
        control.slice(0, -"</think>".length).trimEnd() === marker));
  if (
    !progress ||
    extra !== undefined ||
    (!exact && !artifact) ||
    /^(?:>|```|~~~)/.test(progress) ||
    /^(?: {4}|\t)/.test(line) ||
    /^(?: {4}|\t)/.test(tag) ||
    /[\r\u2028\u2029]|<\/?think>|<!--pi-insistent:continue:/i.test(progress)
  )
    return { rejected: "format" } as const;

  const content = message.content.map((part) =>
    part === block ? { ...block, text: progress } : part,
  );
  return {
    message: { ...message, content },
    progress,
    phase: phase(block.textSignature),
  };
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
