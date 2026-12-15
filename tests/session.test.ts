import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import {
  createAssistantMessageEventStream,
  getSystemMessageText,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import insistent from "../index.ts";
import { CONTINUATION } from "../src/run.ts";
import { STATE } from "../src/settings.ts";
import { answer, catalog, model } from "./fixtures.ts";

// Real Pi loader, transcript, queues and settlement scheduler. Only the model
// transport and auth availability are stubbed. Never discover user resources.
async function setup(
  t: TestContext,
  replies: AssistantMessage[],
  other?: (pi: ExtensionAPI) => void,
  portable = false,
) {
  const root = resolve(".pi");
  await mkdir(root, { recursive: true });
  const cwd = await mkdtemp(join(root, "test-"));
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = cwd;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    await rm(cwd, { recursive: true, force: true });
  });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: other ? [other, insistent] : [insistent],
    systemPromptOverride: () => "Original system instructions",
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.checkAuth = async () => ({ type: "oauth" });
  const selected = portable
    ? getBuiltinModel("anthropic", "claude-sonnet-4-6")
    : { ...getBuiltinModel("openai-codex", "gpt-6.3-astra"), ...model };
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    resourceLoader,
    settingsManager,
    sessionManager,
    modelRuntime,
    model: selected,
    tools: portable ? ["write"] : [],
  });
  t.after(() => session.dispose());
  const prompts: string[] = [];
  const payloads: unknown[] = [];
  const errors: string[] = [];
  const notices: string[] = [];
  const ui: Pick<ExtensionUIContext, "notify" | "setStatus"> = {
    notify(message) {
      notices.push(message);
    },
    setStatus() {},
  };
  await session.bindExtensions({
    uiContext: ui as ExtensionUIContext,
    onError: (error) => errors.push(error.error),
  });
  session.agent.streamFunction = async (target, context, options) => {
    const head = context.messages[0];
    prompts.push(head?.role === "system" ? getSystemMessageText(head) : "");
    const payload = {
      model: target.id,
      input: context.messages.map(({ role }) => ({ role })),
    };
    payloads.push((await options?.onPayload?.(payload, target)) ?? payload);
    const stream = createAssistantMessageEventStream();
    const reply = replies.shift();
    if (!reply) {
      errors.push("Unexpected additional request");
      throw new Error("Unexpected additional request");
    }
    const message = {
      ...reply,
      model: target.id,
      provider: target.provider,
      api: target.api,
    };
    stream.push({ type: "start", partial: message });
    stream.push({
      type: "done",
      reason: reply.stopReason === "toolUse" ? "toolUse" : "stop",
      message,
    });
    stream.end();
    return stream;
  };
  t.after(() => assert.deepEqual(errors, []));
  return {
    session,
    prompts,
    payloads,
    notices,
    cwd,
    branch: () => sessionManager.getBranch(),
  };
}

const progress = () => answer("Checking", { endTurn: false });
const done = () => answer("Finished", { endTurn: true });

test("off → on → off: Pi schedules exactly one extra request without a fake user prompt", async (t) => {
  const { session, prompts, branch } = await setup(t, [
    progress(),
    progress(),
    done(),
    progress(),
  ]);
  await session.prompt("One");
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0]!, /Pi Insistent/);
  await session.prompt("/insistent on");
  await session.prompt("Two");
  assert.equal(prompts.length, 3);
  assert.match(prompts[1]!, /Original system instructions/);
  assert.match(prompts[1]!, /Pi Insistent/);
  assert.match(prompts[2]!, /Pi Insistent/);
  assert.equal(session.getLastAssistantText(), "Finished");
  const entries = branch();
  assert.equal(
    entries.filter(
      (e) => e.type === "custom_message" && e.customType === CONTINUATION && !e.display,
    ).length,
    1,
  );
  assert.equal(
    entries.filter((e) => e.type === "message" && e.message.role === "user").length,
    2,
  );
  await session.prompt("/insistent off");
  await session.prompt("Three");
  assert.equal(prompts.length, 4);
  assert.doesNotMatch(prompts[3]!, /Pi Insistent/);
});

test("Codex policy is request-local; a removed catalog falls back on the next prompt", async (t) => {
  const { session, cwd, payloads, branch, prompts, notices } = await setup(t, [
    done(),
    done(),
  ]);
  const path = join(cwd, "models_cache.json");
  await writeFile(path, JSON.stringify(catalog));
  await session.prompt("/insistent on");
  assert.match(notices.at(-1)!, /on · codex · budget 10 min .*refresh after 5 min/);
  assert.match(notices.at(-1)!, /Persistent effort \(API: disabled\) · next prompt/);
  await session.prompt("First");
  assert.match(JSON.stringify(payloads[0]), /Synthetic model guidance/);
  assert.match(JSON.stringify(payloads[0]), /Synthetic budget guidance/);
  assert.doesNotMatch(prompts[0]!, /adaptive persistence for this request/);
  await session.prompt("/insistent status");
  assert.match(
    notices.at(-1)!,
    /Last prompt: codex · persistent · 0\/10 continuations · 1 request prepared/,
  );
  assert.doesNotMatch(JSON.stringify(branch()), /Synthetic/);
  await rm(path);
  await session.prompt("Second");
  assert.doesNotMatch(JSON.stringify(payloads[1]), /Synthetic/);
  assert.match(prompts[1]!, /Pi Insistent/);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /on · adaptive · budget 30 min/);
  assert.match(notices.at(-1)!, /Last prompt: adaptive/);
});

test("Pi's Codex serializer sends Persistent across a pinned effort, then restores Pi's effort", async (t) => {
  const { session, cwd, notices, branch } = await setup(t, []);
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify(catalog));
  // Use the real request builder and response decoder. The in-memory transport
  // never reads credentials or sends a request, even on a failed assertion.
  const bodies: {
    reasoning: { effort: string };
    input: { type?: string; reasoning?: { effort: string } }[];
  }[] = [];
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
  session.agent.streamFunction = (target, context, options) =>
    streamSimple(target as Model<"openai-codex-responses">, context, {
      ...options,
      transport: "sse",
      apiKey: ["fixture", btoa(JSON.stringify(claims)), "unused"].join("."),
      fetch: async (_url, init) => {
        const body = init!.body!;
        const json =
          typeof body === "string"
            ? body
            : zstdDecompressSync(body as Uint8Array).toString();
        bodies.push(JSON.parse(json));
        const id = bodies.length;
        const item = {
          type: "message",
          role: "assistant",
          id: `msg_${id}`,
          phase: "final_answer",
          status: "completed",
          content: [{ type: "output_text", text: `Response ${id}` }],
        };
        const events = [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, content: [] },
          },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: `resp_${id}`,
              status: "completed",
              output: [item],
              ...(id === 2 ? { end_turn: false } : {}),
            },
          },
        ];
        return new Response(
          events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
  await session.setThinkingLevel("xhigh");
  await session.prompt("Before");
  await session.setThinkingLevel("max");
  await session.prompt("/insistent on");
  await session.prompt("Build");
  assert.equal(session.getLastAssistantText(), "Response 3");
  assert.equal(session.thinkingLevel, "max");
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Last prompt: codex · persistent · 1\/10/);
  await session.prompt("/insistent off");
  await session.prompt("After");
  assert.deepEqual(
    bodies.map((b) => b.reasoning.effort),
    ["xhigh", "disabled", "disabled", "xhigh"],
  );
  const updates = bodies.map((b) =>
    b.input
      .filter((i) => i.type === "configuration_update")
      .map((i) => i.reasoning?.effort),
  );
  assert.deepEqual(updates, [[], ["disabled"], ["disabled"], ["max"]]);
  assert.deepEqual(bodies[2]!.input.slice(0, bodies[1]!.input.length), bodies[1]!.input);
  for (const body of bodies.slice(1, 3)) {
    assert.match(JSON.stringify(body), /<persistent_mode>/);
    assert.doesNotMatch(
      JSON.stringify(body),
      /adaptive persistence for this request|the preceding response was marked unfinished/,
    );
  }
  assert.doesNotMatch(
    JSON.stringify([bodies[0], bodies[3], branch()]),
    /Synthetic model guidance|current_time_reminder|"effort":"disabled"/,
  );
});

test("reload reads the old Codex branch with limit 20 without rewriting it or restarting work", async (t) => {
  const { session, cwd, branch, payloads, notices } = await setup(t, [done()]);
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify(catalog));
  session.sessionManager.appendCustomEntry(STATE, { mode: "codex", limit: 20 });
  await session.reload();
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /on · codex .*limit 20/);
  assert.equal(payloads.length, 0);
  await session.prompt("Next prompt");
  assert.match(JSON.stringify(payloads[0]), /Synthetic budget guidance/);
  assert.deepEqual(
    branch().flatMap((e) =>
      e.type === "custom" && e.customType === STATE ? [e.data] : [],
    ),
    [{ mode: "codex", limit: 20 }],
  );
});

test("switching providers reselects the strategy without another command", async (t) => {
  const { session, cwd, payloads, notices } = await setup(t, [done(), done(), done()]);
  const codexModel = session.model!;
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify(catalog));
  await session.prompt("/insistent on");
  await session.prompt("First");
  await session.setModel(getBuiltinModel("anthropic", "claude-sonnet-4-6"));
  await session.prompt("Second");
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /on · adaptive/);
  await session.setModel(codexModel);
  await session.prompt("Third");
  assert.deepEqual(
    payloads.map((p) => JSON.stringify(p).includes("Synthetic model guidance")),
    [true, false, true],
  );
});

test("limit and budget explain the saved values without starting a prompt or changing settings", async (t) => {
  const { session, notices, branch, prompts } = await setup(t, []);
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 20");
  await session.prompt("/insistent budget 15");
  const before = branch().length;
  await session.prompt("/insistent limit");
  assert.match(notices.at(-1)!, /20 automatic continuations per prompt/);
  assert.match(notices.at(-1)!, /tool calls do not count/);
  await session.prompt("/insistent budget");
  assert.match(notices.at(-1)!, /15 min \(fixed\)/);
  assert.match(notices.at(-1)!, /not a token or spending cap/);
  assert.match(notices.at(-1)!, /budget default/);
  assert.equal(branch().length, before);
  assert.equal(prompts.length, 0);
});

test("read-only help during a run keeps its budget and does not interfere with continuation", async (t) => {
  const { session, cwd, notices, payloads } = await setup(t, [progress(), done()]);
  const path = join(cwd, "models_cache.json");
  await writeFile(path, JSON.stringify(catalog));
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 20");
  const transport = session.agent.streamFunction;
  session.agent.streamFunction = async (...args) => {
    if (!payloads.length) {
      await rm(path);
      await session.prompt("/insistent budget");
      await session.prompt("/insistent limit");
    }
    return transport(...args);
  };
  await session.prompt("Check");
  assert.match(notices.at(-2)!, /Budget: 10 min .*refresh after 5 min/);
  assert.match(notices.at(-1)!, /20 automatic continuations per prompt/);
  assert.equal(payloads.length, 2);
  assert.equal(session.getLastAssistantText(), "Finished");
});

test("an earlier extension's continuation is not duplicated or overwritten", async (t) => {
  let first = true;
  const { session, prompts, branch } = await setup(t, [progress(), done()], (pi) => {
    pi.on("agent_before_settle", (event) => {
      if (!first) return;
      first = false;
      return {
        continue: true,
        entries: [
          ...event.entries,
          {
            type: "custom_message",
            customType: "other",
            display: false,
            content: "Other reminder",
          },
        ],
      };
    });
  });
  await session.prompt("/insistent on");
  await session.prompt("Check");
  assert.equal(prompts.length, 2);
  assert.deepEqual(
    branch().flatMap((e) => (e.type === "custom_message" ? [e.customType] : [])),
    ["other"],
  );
});

test("a continuation limit spans agent restarts but resets for a fresh prompt", async (t) => {
  const { session, prompts } = await setup(t, [
    progress(),
    answer("Again", { endTurn: false }),
    progress(),
    done(),
  ]);
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 1");
  await session.prompt("First");
  assert.equal(prompts.length, 2);
  await session.prompt("Second");
  assert.equal(prompts.length, 4);
});

test("portable provider: a real Pi write triggers a verification reminder without an extra final answer", async (t) => {
  const write = answer("", {
    stopReason: "toolUse",
    content: [
      {
        type: "toolCall",
        name: "write",
        id: "write_1",
        arguments: { path: "out.txt", content: "sample" },
      },
    ],
  });
  const { session, prompts, payloads, branch, cwd } = await setup(
    t,
    [write, answer("Written")],
    undefined,
    true,
  );
  await session.prompt("/insistent on");
  await session.prompt("Write a sample file");
  assert.equal(await readFile(join(cwd, "out.txt"), "utf8"), "sample");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /Files changed/);
  assert.doesNotMatch(JSON.stringify(branch()), /Files changed/);
  assert.doesNotMatch(JSON.stringify(payloads), /Synthetic/);
});

test("user steering takes precedence and disarms the old task even when the new reply is unfinished", async (t) => {
  let steer = true;
  const { session, prompts, branch } = await setup(t, [progress(), progress()], (pi) => {
    pi.on("message_end", ({ message }) => {
      if (message.role === "assistant" && steer) {
        steer = false;
        pi.sendUserMessage("Change of plan", { deliverAs: "steer" });
      }
    });
  });
  await session.prompt("/insistent on");
  await session.prompt("First plan");
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1]!, /Pi Insistent/);
  assert.equal(
    branch().some((e) => e.type === "custom_message" && e.customType === CONTINUATION),
    false,
  );
});

test("/insistent off works mid-run and does not abort or resubmit the original request", async (t) => {
  const { session, prompts } = await setup(t, [progress(), progress()]);
  await session.prompt("/insistent on");
  const transport = session.agent.streamFunction;
  session.agent.streamFunction = async (...args) => {
    await session.prompt("/insistent off");
    return transport(...args);
  };
  await session.prompt("Start");
  assert.equal(session.getLastAssistantText(), "Checking");
  assert.equal(prompts.length, 1);
  session.agent.streamFunction = transport;
  await session.prompt("Next prompt");
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1]!, /Pi Insistent/);
});

test("aborting at the first response cannot start a second request", async (t) => {
  const { session, prompts } = await setup(t, [progress()], (pi) => {
    pi.on("message_end", ({ message }, ctx) => {
      if (message.role === "assistant") ctx.abort();
    });
  });
  await session.prompt("/insistent on");
  await session.prompt("Start");
  assert.equal(prompts.length, 1);
  assert.equal(session.isStreaming, false);
});
