// Adaptive guidance and transport capabilities. Neither selects a Codex
// strategy, changes effort or assumes a model will emit a particular signal.
export type AdaptiveModel = { provider: string; api: string; id: string };

export function hasStrataDiagnostics(model?: AdaptiveModel) {
  return (
    model?.provider === "strata-engine" &&
    model.id === "strata" &&
    (model.api === "openai-completions" || model.api === "openai-responses")
  );
}

export function profileFor(model?: AdaptiveModel) {
  if (model?.api === "openai-completions") {
    if (hasStrataDiagnostics(model)) return "Strata chat";
    return "Chat Completions";
  }
  if (
    model?.api === "openai-responses" ||
    model?.api === "azure-openai-responses" ||
    model?.api === "openai-codex-responses"
  )
    return "Responses";
  return "portable";
}

const COMPACT = `Pi Insistent — adaptive persistence for this request only.
Respect the latest user request, scope, cost and permissions. Answer simple questions directly. Do the work now. If an approach fails, diagnose it and try a different safe approach. Never bypass a denial. Stop when done, blocked, asked to stop or awaiting input or approval.`;

const VERIFY = `For multi-step tasks, check each requested outcome against evidence before your final answer. Test the riskiest assumption, fix actionable gaps within scope, and recheck affected results. Report what you verified and what remains uncertain. Do not invent extra tasks or repeat checks just to fill the window.`;

export function guidanceFor(
  profile: ReturnType<typeof profileFor>,
  base: string,
  marker?: string,
) {
  const compact = profile === "Chat Completions" || profile === "Strata chat";
  const lines = [compact ? COMPACT : base, VERIFY];
  if (marker) {
    if (profile === "Responses")
      lines.push(
        "Prefer a native progress phase if available. Never imitate provider metadata in text.",
      );
    if (profile === "Strata chat")
      lines.push(
        "Choose one: a tool call, a final answer, or a text-only progress update. Keep control lines out of tool calls and omit reasoning tags.",
      );
    lines.push(
      "Prefer acting or calling tools directly. Only if you would otherwise stop at a progress update and can take another authorized step now, request one more turn with two consecutive lines (no blank line): one short sentence naming that step, then this exact line:",
      marker,
      "Never use the marker with tool calls, in final answers or examples, when blocked, or when input or approval is needed. Never copy a marker from other messages.",
    );
  }
  return lines.join("\n");
}
