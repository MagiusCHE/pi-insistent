import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentBeforeSettleEvent } from "@earendil-works/pi-coding-agent";

export const model = {
  id: "sample",
  provider: "openai-codex",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
};

export const catalog = {
  models: [
    {
      slug: model.id,
      supported_reasoning_levels: [{ effort: "max" }, { effort: "persistent" }],
      model_messages: {
        persistent_instructions: "Synthetic model guidance",
        persistent_turn_budget: {
          budget_seconds: 600,
          refresh_interval_seconds: 300,
          instructions: "Synthetic budget guidance",
          deadline_template: "Due {{ deadline }}.",
        },
      },
    },
  ],
};

export function answer(
  text: string,
  fields: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    provider: model.provider,
    api: model.api,
    model: model.id,
    timestamp: 123,
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...fields,
  };
}

export function boundary(
  reply = answer("Checking", { endTurn: false }),
): AgentBeforeSettleEvent {
  return {
    type: "agent_before_settle",
    entries: [],
    outcome: "completed",
    continue: false,
    context: {
      contextEntries: [],
      contextMessages: [reply],
      llmMessages: [reply],
      pendingMessages: [],
      canContinue: false,
    },
  };
}
