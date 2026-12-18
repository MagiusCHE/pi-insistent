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
  script: (
    request: number,
    tag: string,
  ) => {
    content: string;
    write?: boolean;
    id?: string | null;
    chunks?: {
      delta: Record<string, unknown>;
      id?: string;
      extra?: Record<string, unknown>;
      finish?: string;
    }[];
    status?: number;
  },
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
        const {
          content,
          write,
          id = `chatcmpl_${requests.length}`,
          chunks,
          status,
        } = script(requests.length, tag);
        if (status)
          return Response.json(
            { error: { message: "Temporarily unavailable" } },
            { status },
          );
        if (chunks)
          return sse(
            chunks.map(({ id: chunkId, delta, extra, finish }) => ({
              object: "chat.completion.chunk",
              model: model.id,
              id: chunkId ?? id,
              choices: [{ index: 0, delta, finish_reason: finish ?? null }],
              ...extra,
            })),
          );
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
            id: id ?? undefined,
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
  text?: string;
  phase?: "commentary" | "final_answer";
  end_turn?: boolean;
  splitMarker?: boolean;
  noId?: boolean;
  marker?: boolean;
  extra?: Record<string, unknown>;
}

export async function responsesTransport(
  session: AgentSession,
  turns: ResponseTurn[],
  target = { provider: fixture.provider, id: fixture.id },
) {
  const model: Model<"openai-responses"> = {
    ...fixture,
    ...target,
    api: "openai-responses",
  };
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
        const {
          phase,
          end_turn,
          splitMarker,
          noId,
          marker,
          extra,
          text = `Report ${id}`,
        } = turns[id - 1] ?? {};
        const responseId = noId ? undefined : `resp_${id}`;
        const tag = JSON.stringify(requests.at(-1)).match(
          /<!--pi-insistent:continue:[a-f0-9]+-->/,
        )?.[0];
        if ((splitMarker || marker) && !tag) throw new Error("Missing marker");
        const item = {
          type: "message",
          role: "assistant",
          id: `msg_${id}`,
          phase,
          status: "completed",
          content: [
            {
              type: "output_text",
              text: marker ? `${text}\n${tag}` : text,
            },
          ],
        };
        const output = [item];
        if (splitMarker) {
          output.push({
            ...item,
            id: "msg_extra",
            content: [{ type: "output_text", text: tag! }],
          });
        }
        return sse([
          ...(noId
            ? [{ type: "response.created", response: { status: "in_progress" } }]
            : []),
          ...output.flatMap((part, output_index) => [
            {
              type: "response.output_item.added",
              output_index,
              item: { ...part, content: [] },
            },
            { type: "response.output_item.done", output_index, item: part },
          ]),
          {
            type: "response.completed",
            response: { id: responseId, status: "completed", output, end_turn, ...extra },
          },
        ]);
      },
    });
  return requests;
}
