// Exercise Pi's actual adapters without loading user configuration or opening
// a socket. The fetch callbacks below are the entire synthetic provider.
import type { Model } from "@earendil-works/pi-ai";
import { streamSimple as chat } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responses } from "@earendil-works/pi-ai/api/openai-responses";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

const fixture = {
  provider: "local-fixture",
  baseUrl: "https://fixture.invalid/v1",
  id: "local",
  name: "Local",
  input: ["text"],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4000,
} satisfies Omit<Model<"openai-completions">, "api">;

function sse(events: unknown[]) {
  return new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

type ChatMessage = {
  role: string;
  content: string | { type: "text"; text: string }[];
};

export async function chatTransport(
  session: AgentSession,
  script: (request: number, tag: string) => { content: string; write?: boolean },
  target = { provider: fixture.provider, id: fixture.id },
) {
  const model: Model<"openai-completions"> = {
    ...fixture,
    ...target,
    api: "openai-completions",
  };
  await session.setModel(model);
  const requests: ChatMessage[][] = [];
  session.agent.streamFunction = (_, context, options) =>
    chat(model, context, {
      ...options,
      apiKey: "fixture",
      maxRetries: 0,
      fetch: async (_url, init) => {
        const { messages } = JSON.parse(init!.body as string);
        requests.push(messages);
        const tag =
          messages[0].content.match(/<!--pi-insistent:continue:[a-f0-9]+-->/)?.[0] ?? "";
        const { content, write } = script(requests.length, tag);
        const tool_calls = write
          ? [
              {
                index: 0,
                id: "probe_write",
                type: "function",
                function: {
                  name: "write",
                  arguments: JSON.stringify({ path: "probe.txt", content: "ok" }),
                },
              },
            ]
          : undefined;
        return sse([
          {
            id: `chatcmpl_${requests.length}`,
            object: "chat.completion.chunk",
            model: model.id,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content, tool_calls },
                finish_reason: write ? "tool_calls" : "stop",
              },
            ],
          },
        ]);
      },
    });
  return requests;
}

interface ResponseTurn {
  phase?: "commentary" | "final_answer";
  end_turn?: boolean;
}

export async function responsesTransport(session: AgentSession, turns: ResponseTurn[]) {
  const model: Model<"openai-responses"> = { ...fixture, api: "openai-responses" };
  await session.setModel(model);
  const requests: unknown[] = [];
  session.agent.streamFunction = (_, context, options) =>
    responses(model, context, {
      ...options,
      apiKey: "fixture",
      maxRetries: 0,
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init!.body as string));
        const id = requests.length;
        const { phase, end_turn } = turns[id - 1] ?? {};
        const item = {
          type: "message",
          role: "assistant",
          id: `msg_${id}`,
          phase,
          status: "completed",
          content: [{ type: "output_text", text: `Report ${id}` }],
        };
        return sse([
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, content: [] },
          },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: { id: `resp_${id}`, status: "completed", output: [item], end_turn },
          },
        ]);
      },
    });
  return requests;
}
