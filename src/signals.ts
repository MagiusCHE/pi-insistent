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
  const offset = block.text.indexOf(marker);
  const suffix = block.text.slice(offset + marker.length).trimEnd();
  const artifact =
    message.api === "openai-completions" &&
    /^[ \t]*(?:\r?\n[ \t]*)?<\/think>$/.test(suffix);
  if (suffix && !artifact) return { rejected: "format" } as const;

  // Ignore blank separators only before the marker. Never collapse lines
  // after it, accept a second progress line or unindent Markdown code.
  const prefix = block.text.slice(0, offset);
  const lines = prefix.split(/\r?\n/);
  const indent = lines.pop()!;
  const [line, extra] = lines.filter((value) => /[^ \t]/.test(value));
  if (
    !line ||
    extra !== undefined ||
    !/^ {0,3}$/.test(indent) ||
    !/^ {0,3}\S/.test(line) ||
    /^(?:>|```|~~~)/.test(line.trimStart()) ||
    /[\r\u2028\u2029]|<\/?think>|<!--pi-insistent:continue:/i.test(line)
  )
    return { rejected: "format" } as const;

  // A leading blank line is outside the protocol. The isolated control is
  // still unambiguous; remove it without authorizing another turn.
  const leadingBlank = line !== lines[0];
  const progress = line.trim();
  const text = leadingBlank ? prefix.trimEnd() : progress;
  const content = message.content.map((part) =>
    part === block ? { ...block, text } : part,
  );
  const cleaned = { ...message, content };
  if (leadingBlank) return { rejected: "format", message: cleaned } as const;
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
