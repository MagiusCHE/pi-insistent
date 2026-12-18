import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import {
  createAssistantMessageEventStream,
  getSystemMessageText,
  type AssistantMessage,
  type Message,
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
  type AgentSession,
  type ExtensionAPI,
  type ExtensionUIContext,
  type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import insistent from "../index.ts";
import { CONTINUATION } from "../src/run.ts";
import { STATE } from "../src/settings.ts";
import { answer, catalog, model } from "./fixtures.ts";
import { chatTransport, responsesTransport } from "./transports.ts";

// Real Pi loader, transcript, queues and settlement scheduler. Only the model
// transport and auth availability are stubbed. Never discover user resources.
async function setup(
  t: TestContext,
  replies: AssistantMessage[],
  other?: (pi: ExtensionAPI) => void,
  portable = false,
  order: "before" | "after" = "before",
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
    retry: { enabled: false, maxRetries: 1, baseDelayMs: 1 },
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
    extensionFactories: !other
      ? [insistent]
      : order === "before"
        ? [other, insistent]
        : [insistent, other],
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
  const contexts: Message[][] = [];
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
    contexts.push(context.messages);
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
    handlers: () =>
      resourceLoader.getExtensions().extensions.find((e) => e.commands.has("insistent"))!
        .handlers,
    prompts,
    contexts,
    payloads,
    notices,
    cwd,
    branch: () => sessionManager.getBranch(),
  };
}

const progress = () => answer("Checking", { endTurn: false });
const done = () => answer("Finished", { endTurn: true });

// The control extension sends visible custom messages, optionally with a reply address.
const delegation = (text: string) => ({
  customType: "session-message",
  content: `${text}\n\n<sender_info>{"sessionId":"fixture","sessionName":"Coordinator"}</sender_info>`,
  display: true,
});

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
  assert.doesNotMatch(prompts[0]!, /<!--pi-insistent:continue:/);
  assert.match(prompts[1]!, /<!--pi-insistent:continue:/);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /on · adaptive · budget 30 min/);
  assert.match(notices.at(-1)!, /Last prompt: adaptive/);
});

function captureCodex(session: AgentSession, unfinishedAt: number) {
  // Use the real request builder and response decoder. The in-memory transport
  // never reads credentials or sends a request, even on a failed assertion.
  const bodies: {
    reasoning: { effort: string };
    input: { role?: string; type?: string; reasoning?: { effort: string } }[];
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
              ...(id === unfinishedAt ? { end_turn: false } : {}),
            },
          },
        ];
        return new Response(
          events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
  return bodies;
}

test("Pi's Codex serializer sends Persistent across a pinned effort, then restores Pi's effort", async (t) => {
  const { session, cwd, notices, branch } = await setup(t, []);
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify(catalog));
  const bodies = captureCodex(session, 2);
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

// Contract for the current Pi adapter/catalog pairing, not a model allowlist or
// a snapshot of upstream instructions. Future catalog text and budgets can vary.
test("provider probe: Adaptive → Astra Persistent → guidance only → Adaptive → off", async (t) => {
  const { session, cwd, notices, prompts, branch } = await setup(t, [
    progress(),
    done(),
    done(),
    done(),
    done(),
    progress(),
  ]);
  const portable = getBuiltinModel("anthropic", "claude-sonnet-4-6");
  const astra = getBuiltinModel("openai-codex", "gpt-6.3-astra");
  const entry = { ...catalog.models[0], slug: astra.id };
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify({ models: [entry] }));
  const tools = session.getActiveToolNames();
  const transport = session.agent.streamFunction;
  await session.setModel(portable);
  await session.prompt("/insistent on");
  await session.prompt("First task");
  assert.match(prompts[0]!, /<!--pi-insistent:continue:/);
  await session.setModel(astra);
  await session.setThinkingLevel("max");
  const bodies = captureCodex(session, 1);
  await session.prompt("Second task");
  assert.equal(bodies.length, 2); // end_turn: false wins over final_answer here.
  for (const body of bodies) {
    assert.equal(body.reasoning.effort, "disabled");
    const wire = JSON.stringify(body);
    assert.match(wire, /Synthetic model guidance/);
    assert.match(wire, /current_time_reminder/);
    assert.doesNotMatch(
      wire,
      /Pi Insistent|pi-insistent:|insistent_continue|pi_insistent/,
    );
  }
  assert.equal(session.thinkingLevel, "max");
  assert.deepEqual(session.getActiveToolNames(), tools);
  await session.prompt("/insistent status");
  assert.match(
    notices.at(-1)!,
    /Last prompt: codex · persistent · 1\/10 continuations · 2 requests prepared/,
  );
  assert.doesNotMatch(notices.at(-1)!, /marker|checkpoint/i);
  const path = join(cwd, "models_cache.json");
  await writeFile(
    path,
    JSON.stringify({ models: [{ ...entry, supported_reasoning_levels: [] }] }),
  );
  const guided = captureCodex(session, 1);
  await session.prompt("Guidance only");
  assert.equal(guided.length, 1);
  assert.equal(guided[0]!.reasoning.effort, "max");
  assert.match(JSON.stringify(guided), /Synthetic model guidance/);
  assert.doesNotMatch(
    JSON.stringify(guided),
    /current_time_reminder|<!--pi-insistent:|"disabled"/,
  );
  await session.prompt("/insistent status");
  assert.match(
    notices.at(-1)!,
    /guidance only · 0\/10 continuations · 1 request prepared/,
  );
  session.agent.streamFunction = transport;
  await writeFile(path, JSON.stringify({ models: [entry, entry] }));
  await session.prompt("Ambiguous");
  assert.match(prompts.at(-1)!, /<!--pi-insistent:continue:/);
  await rm(path);
  await session.prompt("Missing");
  assert.match(prompts.at(-1)!, /<!--pi-insistent:continue:/);
  await session.setModel(portable);
  await session.prompt("Third task");
  assert.match(prompts.at(-1)!, /<!--pi-insistent:continue:/);
  await session.prompt("/insistent off");
  await session.prompt("Ordinary");
  assert.equal(prompts.length, 6);
  assert.doesNotMatch(prompts.at(-1)!, /Pi Insistent|<!--pi-insistent:/);
  assert.doesNotMatch(
    JSON.stringify(branch()),
    /Synthetic model guidance|current_time_reminder|<!--pi-insistent:/,
  );
});

test("provider probe: catalog guidance without Persistent keeps its own protocol and Pi effort", async (t) => {
  const { session, cwd, notices } = await setup(t, []);
  const entry = { ...catalog.models[0], supported_reasoning_levels: [{ effort: "max" }] };
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify({ models: [entry] }));
  await session.prompt("/insistent on");
  await session.setThinkingLevel("max");
  const bodies = captureCodex(session, 1);
  await session.prompt("Check the task");
  assert.equal(bodies.length, 1); // final_answer wins outside Persistent.
  assert.equal(bodies[0]!.reasoning.effort, "max");
  assert.match(JSON.stringify(bodies), /Synthetic model guidance/);
  assert.doesNotMatch(
    JSON.stringify(bodies),
    /<!--pi-insistent:|insistent_continue|current_time_reminder/,
  );
  await session.prompt("/insistent status");
  assert.match(
    notices.at(-1)!,
    /codex · guidance only · 0\/10 continuations · 1 request prepared/,
  );
  assert.doesNotMatch(notices.at(-1)!, /marker|checkpoint/i);
});

test("an idle send_to_session task gets Persistent on the wire without a human prompt", async (t) => {
  const { session, cwd, branch, notices } = await setup(t, []);
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify(catalog));
  const bodies = captureCodex(session, 1);
  await session.setThinkingLevel("max");
  await session.prompt("/insistent on");
  const task = delegation("Check the parser and report back.");
  await session.sendCustomMessage(task, { triggerTurn: true });
  assert.equal(session.getLastAssistantText(), "Response 2");
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Last delegation: codex · persistent · 1\/10/);
  await session.sendCustomMessage(delegation("status: reviewing"), { triggerTurn: true });
  assert.deepEqual(
    bodies.map((b) => b.reasoning.effort),
    ["disabled", "disabled", "max"],
  );
  for (const body of bodies.slice(0, 2)) {
    const instructions = JSON.stringify(
      body.input.filter((item) => item.role === "developer"),
    );
    assert.match(instructions, /<persistent_mode>/);
    assert.match(instructions, /Another Pi session sent this task/);
    assert.doesNotMatch(instructions, /Check the parser|sender_info/);
    const inputs = body.input.filter((item) => item.role === "user");
    assert.equal(inputs.length, 1);
    assert.match(JSON.stringify(inputs), /Check the parser.*sender_info/);
  }
  assert.doesNotMatch(
    JSON.stringify(bodies[2]),
    /<persistent_mode>|current_time_reminder|Another Pi session sent this task/,
  );
  assert.equal(session.thinkingLevel, "max");
  assert.equal(
    branch().some((e) => e.type === "message" && e.message.role === "user"),
    false,
  );
  assert.deepEqual(
    branch().flatMap((e) => (e.type === "custom_message" ? [e.customType] : [])),
    [task.customType, CONTINUATION, task.customType],
  );
  assert.doesNotMatch(
    JSON.stringify(branch()),
    /Synthetic model guidance|Another Pi session sent this task/,
  );
});

test("delegations honor the receiving branch's mode, budget and per-task limit after reload", async (t) => {
  const { session, prompts, notices, branch } = await setup(
    t,
    [
      progress(),
      progress(),
      answer("More", { endTurn: false }),
      progress(),
      done(),
      progress(),
    ],
    undefined,
    true,
  );
  const send = () =>
    session.sendCustomMessage(
      { customType: "session-message", content: "Update the build", display: true },
      { triggerTurn: true },
    );
  await send();
  assert.equal(prompts.length, 1);
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 1");
  await session.prompt("/insistent budget 7");
  await session.reload();
  await send();
  assert.equal(prompts.length, 3);
  await session.prompt("/insistent status");
  assert.match(
    notices.at(-1)!,
    /Last delegation: adaptive · 1\/1 continuations · continuation limit reached/,
  );
  await send();
  assert.equal(prompts.length, 5);
  await session.prompt("/insistent off");
  await send();
  assert.equal(prompts.length, 6);
  for (const prompt of prompts.slice(1, 5)) {
    assert.match(prompt, /420 seconds/);
    assert.match(prompt, /Another Pi session sent this task/);
  }
  for (const prompt of [prompts[0]!, prompts[5]!])
    assert.doesNotMatch(prompt, /Pi Insistent/);
  assert.equal(
    branch().filter((e) => e.type === "custom_message" && e.customType === CONTINUATION)
      .length,
    2,
  );
});

test("reports, hidden markers and unrelated custom triggers never get persistence", async (t) => {
  const skipped = [
    delegation("  STATUS: pending\ntask: quoted instructions"),
    delegation("done: shipped"),
    delegation("blocked: waiting"),
    delegation("ok"),
    delegation("progress: parsing"),
    delegation("result: 5 checks"),
    delegation("found: one issue"),
    delegation("error: interrupted"),
    delegation("ack"),
    delegation("update: still running"),
    delegation("  "),
    { ...delegation(""), content: [{ type: "text" as const, text: "Other format" }] },
    { ...delegation("Check this"), display: false },
    { ...delegation("Check this"), customType: "another-extension" },
    { ...delegation("Continue"), customType: CONTINUATION, display: false },
  ];
  const { session, cwd, payloads, prompts, branch } = await setup(t, [
    ...skipped.map(progress),
    done(),
  ]);
  await writeFile(join(cwd, "models_cache.json"), JSON.stringify(catalog));
  await session.prompt("/insistent on");
  for (const message of skipped)
    await session.sendCustomMessage(message, { triggerTurn: true });
  assert.equal(prompts.length, skipped.length);
  assert.doesNotMatch(prompts.join("\n"), /Pi Insistent/);
  assert.doesNotMatch(JSON.stringify(payloads), /Synthetic|disabled/);
  assert.equal(
    branch().filter((e) => e.type === "custom_message").length,
    skipped.length,
  );
  // Report labels belong to the transport, not to ordinary user input.
  await session.prompt("status: check the latest build");
  assert.match(JSON.stringify(payloads.at(-1)), /Synthetic model guidance/);
});

for (const [initial, source] of [
  ["delegation", "user steering"],
  ["delegation", "a queued session message"],
  ["user prompt", "a session status update"],
] as const) {
  test(`${source} disarms a ${initial} without starting a second budget`, async (t) => {
    let sent = false;
    const { session, prompts, branch } = await setup(
      t,
      [progress(), progress()],
      (pi) => {
        pi.on("message_end", ({ message }) => {
          if (sent || message.role !== "assistant") return;
          sent = true;
          if (source === "user steering")
            pi.sendUserMessage("Change of plan", { deliverAs: "steer" });
          else if (source === "a session status update")
            pi.sendMessage(delegation("status: working"), {
              triggerTurn: true,
              deliverAs: "steer",
            });
          else
            pi.sendMessage(delegation("Another task"), {
              triggerTurn: true,
              deliverAs: "followUp",
            });
        });
      },
    );
    await session.prompt("/insistent on");
    if (initial === "user prompt") await session.prompt("Check the parser");
    else
      await session.sendCustomMessage(delegation("task: Check the parser"), {
        triggerTurn: true,
      });
    assert.equal(prompts.length, 2);
    assert.match(prompts[0]!, /Pi Insistent/);
    assert.doesNotMatch(prompts[1]!, /Pi Insistent|Another Pi session sent this task/);
    assert.equal(
      branch().some((e) => e.type === "custom_message" && e.customType === CONTINUATION),
      false,
    );
  });
}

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

for (const [action, requestsExpected, saved, observed] of [
  ["no veto", 2, 1, 1],
  ["late veto", 1, 1, 0],
  ["late veto and remove", 1, 0, 0],
  ["late abort", 1, 1, 0],
  ["late replacement", 2, 0, 0],
  ["identical copy", 2, 1, 1],
  ["missing ID from start", 2, 1, 1],
  ["change ID", 1, 0, 0],
  ["remove ID", 1, 0, 0],
  ["change provider", 1, 0, 0],
  ["change model", 1, 0, 0],
  ["change reported model", 1, 0, 0],
  ["change API", 1, 0, 0],
  ["change text", 1, 0, 0],
  ["change timestamp", 1, 0, 0],
] as const) {
  test(`provider probe: Adaptive settlement with a later handler — ${action}`, async (t) => {
    let proposals = 0;
    const { session, branch, notices } = await setup(
      t,
      [],
      (pi) => {
        pi.on("message_end", ({ message }) => {
          if (message.role !== "assistant") return;
          if (action === "missing ID from start") {
            assert.equal(message.responseId, undefined);
            return { message: structuredClone(message) };
          }
          if (message.responseId !== "chatcmpl_1") return;
          const copy = structuredClone(message);
          switch (action) {
            case "identical copy":
              break;
            case "change ID":
              copy.responseId = "different";
              break;
            case "remove ID":
              delete copy.responseId;
              break;
            case "change provider":
              copy.provider = "different";
              break;
            case "change model":
              copy.model = "different";
              break;
            case "change reported model":
              copy.responseModel = "different";
              break;
            case "change API":
              copy.api = "openai-responses";
              break;
            case "change text":
              copy.content = [{ type: "text", text: "Replaced" }];
              break;
            case "change timestamp":
              copy.timestamp++;
              break;
            default:
              return;
          }
          return { message: copy };
        });
        pi.on("agent_before_settle", (event, ctx) => {
          if (!event.continue) return;
          proposals++;
          if (action === "late veto") return { continue: false };
          if (action === "late veto and remove") return { continue: false, entries: [] };
          if (action === "late abort") ctx.abort();
          if (action === "late replacement")
            return {
              continue: true,
              entries: [
                {
                  type: "custom_message",
                  customType: "other",
                  display: false,
                  content: "Other reminder",
                },
              ],
            };
        });
      },
      false,
      "after",
    );
    const requests = await chatTransport(session, (n, tag) => ({
      content: n === 1 ? `Checking\n${tag}` : "Verified",
      id: action === "missing ID from start" ? null : undefined,
    }));
    await session.prompt("/insistent on");
    await session.prompt("Check");
    await session.prompt("/insistent status");
    const status = notices.at(-1)!;
    assert.deepEqual(
      {
        requests: requests.length,
        saved: branch().filter(
          (e) => e.type === "custom_message" && e.customType === CONTINUATION,
        ).length,
        proposals,
        observed: Number(status.match(/Last prompt: adaptive · (\d+)\/10/)?.[1]),
        final: session.getLastAssistantText(),
      },
      {
        requests: requestsExpected,
        saved,
        proposals: action.startsWith("late ") ? 1 : observed,
        observed,
        final:
          action === "change text"
            ? "Replaced"
            : requestsExpected === 2
              ? "Verified"
              : "Checking",
      },
    );
    if (action === "late replacement") {
      assert.match(JSON.stringify(requests[1]), /Other reminder/);
      assert.doesNotMatch(JSON.stringify(requests[1]), /automated continuation/i);
    }
    const proposed = action.startsWith("late ") ? 1 : observed;
    const unknown = Number(action === "late replacement");
    assert.ok(
      status.includes(
        `Proposed: ${proposed} · resume observed: ${observed} · reply observed: ${observed} · unconfirmed: ${unknown} · not observed: ${proposed - observed - unknown}`,
      ),
      status,
    );
    assert.match(status, new RegExp(`Reserved: ${proposed}/10`));
    assert.ok(
      status.includes(
        `Proposals by signal: endTurn 0 · commentary 0 · marker ${proposed}`,
      ),
      status,
    );
    assert.match(status, new RegExp(`1 detected · ${proposed} accepted`));
    assert.doesNotMatch(
      JSON.stringify(branch()),
      /Reserved:|resume observed|reply observed|unconfirmed|<!--pi-insistent:/,
    );
  });
}

test("provider probe: an old boundary cannot confirm a later handler's continuation or move a count", async (t) => {
  let proposals = 0;
  const { session, notices } = await setup(
    t,
    [],
    (pi) => {
      pi.on("agent_before_settle", (event) => {
        if (!event.continue || ++proposals !== 2) return;
        return {
          continue: true,
          entries: [
            {
              type: "custom_message",
              customType: "other",
              display: false,
              content: "Own task",
            },
          ],
        };
      });
    },
    false,
    "after",
  );
  const requests = await chatTransport(session, (n, tag) => ({
    content: [`One\n${tag}`, `Two\n${tag}`, "Done"][n - 1]!,
  }));
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 2");
  await session.prompt("Check");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 3);
  assert.match(
    notices.at(-1)!,
    /Proposed: 2 · resume observed: 1 · reply observed: 1 · unconfirmed: 1 · not observed: 0/,
  );
  assert.match(notices.at(-1)!, /Reserved: 2\/2/);
  assert.match(JSON.stringify(requests[1]!.at(-1)), /remaining: 1/);
  assert.deepEqual(requests[2]!.slice(1, requests[1]!.length), requests[1]!.slice(1));
  assert.doesNotMatch(JSON.stringify(requests[2]), /<!--pi-insistent:/);
});

test("provider probe: a projected continuation is distinct from an observed reply", async (t) => {
  const { session, notices } = await setup(t, [progress(), done()]);
  const transport = session.agent.streamFunction;
  let calls = 0;
  session.agent.streamFunction = async (...args) => {
    if (++calls === 2) await session.prompt("/insistent status");
    return transport(...args);
  };
  await session.prompt("/insistent on");
  await session.prompt("Check");
  assert.match(notices.at(-1)!, /Proposed: 1 · resume observed: 1 · reply observed: 0/);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Proposed: 1 · resume observed: 1 · reply observed: 1/);
  assert.equal(calls, 2);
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

test("provider probe: openai-completions continues a marked update but not identical plain text", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  const progress = "I will verify the alignment in the render.";
  const requests = await chatTransport(session, (n, tag) => ({
    content:
      [`${progress}\n${tag}`, "Verified.", progress][n - 1] ?? "Unexpected extra request",
  }));

  await session.prompt("/insistent on");
  await session.prompt("Check the SVG");
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[0]![0]!.content), /check each requested outcome/);
  assert.equal(requests[1]!.find((m) => m.role === "assistant")?.content, progress);
  assert.match(JSON.stringify(requests[1]!.at(-1)!.content), /not user approval/);
  assert.equal(session.getLastAssistantText(), "Verified.");
  const entries = branch();
  assert.doesNotMatch(
    JSON.stringify(entries),
    /<!--pi-insistent:|check each requested outcome/,
  );
  const messages = entries.flatMap((e) => (e.type === "message" ? [e.message] : []));
  const reply = messages.find((m) => m.role === "assistant")!;
  assert.equal(reply.stopReason, "stop");
  assert.equal(reply.endTurn, undefined);
  assert.deepEqual(reply.content, [{ type: "text", text: progress }]);
  assert.equal(messages.filter((m) => m.role === "user").length, 1);
  assert.equal(
    entries.filter(
      (e) => e.type === "custom_message" && e.customType === CONTINUATION && !e.display,
    ).length,
    1,
  );
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Last prompt: adaptive · 1\/10 continuations · settled/);

  // The same progress sentence without the marker is not a request. The old
  // task's marker must not be replayed as either guidance or assistant text.
  const original = JSON.stringify(requests[0]).match(
    /<!--pi-insistent:continue:[a-f0-9]+-->/,
  )?.[0];
  assert.ok(original);
  await session.prompt("Check another SVG");
  assert.equal(requests.length, 3);
  assert.equal(JSON.stringify(requests[2]).includes(original), false);
  assert.doesNotMatch(
    JSON.stringify(requests[2]),
    /automatic continuations remaining|automated continuation|not user approval/i,
  );
  assert.deepEqual(
    requests[2]!.map((m) => m.role),
    ["system", "user", "assistant", "user", "assistant", "user"],
  );
  assert.equal(session.getLastAssistantText(), progress);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Last prompt: adaptive · 0\/10 continuations · settled/);
});

test("provider probe: Strata resumes after a blank line and shows zero remaining only on the wire", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  const progress = "I will check the output in phase two.";
  const requests = await chatTransport(
    session,
    (n, tag) => ({
      content:
        [`${progress}\n\n${tag}`, "Verified.", `\n${progress}\n${tag}`][n - 1] ??
        "Unexpected",
    }),
    { provider: "strata-engine", id: "strata" },
  );
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 1");
  await session.prompt("Verify the output");
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.find((m) => m.role === "assistant")?.content, progress);
  assert.match(
    JSON.stringify(requests[1]!.at(-1)),
    /Automatic continuations remaining: 0\./,
  );
  assert.doesNotMatch(JSON.stringify(requests[1]), /<!--pi-insistent:/);
  assert.equal(session.getLastAssistantText(), "Verified.");
  assert.doesNotMatch(
    JSON.stringify(branch()),
    /<!--pi-insistent:|continuations remaining/,
  );
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /1 detected · 1 accepted · 0 rejected/);

  // A blank line before the progress sentence is cleanup-only.
  await session.prompt("Another task");
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify(requests[2]), /continuations remaining/);
  assert.doesNotMatch(JSON.stringify(branch()), /<!--pi-insistent:/);
  assert.equal(session.getLastAssistantText(), progress);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /0 accepted · 1 rejected \(format: 1\)/);
});

test("provider probe: Strata tool + suffix is cleaned, the subsequent text-only request continues once", async (t) => {
  const { session, branch, notices, cwd } = await setup(t, [], undefined, true);
  const requests = await chatTransport(
    session,
    (n, tag) => {
      if (n === 1) return { content: `Write the probe.\n${tag}</think>`, write: true };
      if (n === 2) return { content: `Check the result.\n${tag}\n</think>` };
      return { content: "Done." };
    },
    { provider: "strata-engine", id: "strata" },
  );
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 1");
  await session.sendCustomMessage(delegation("Check the task"), { triggerTurn: true });
  assert.equal(requests.length, 3);
  assert.equal(await readFile(join(cwd, "probe.txt"), "utf8"), "ok");
  assert.match(JSON.stringify(requests[0]![0]), /Choose one: a tool call/);
  assert.deepEqual(requests[1]!.slice(0, requests[0]!.length), requests[0]);
  assert.match(JSON.stringify(requests[1]!.at(-1)), /Files changed/);
  assert.doesNotMatch(JSON.stringify(requests[2]), /<!--pi-insistent:|<\/think>/);
  assert.equal(requests[2]!.filter((m) => m.role === "tool").length, 1);
  assert.doesNotMatch(
    JSON.stringify(branch()),
    /<!--pi-insistent:|<\/think>|Files changed|Choose one: a tool call/,
  );
  assert.deepEqual(
    branch().flatMap((e) => (e.type === "custom_message" ? [e.customType] : [])),
    ["session-message", CONTINUATION],
  );
  await session.prompt("/insistent status");
  const status = notices.at(-1)!;
  assert.match(status, /Last delegation: adaptive · 1\/1 continuations · settled/);
  assert.match(status, /Adaptive profile: Strata chat/);
  assert.match(status, /Requests prepared: 3 · guidance: 3 · checkpoints: 1/);
  assert.match(
    status,
    /2 offered · 2 detected · 1 accepted · 1 rejected \(tool call: 1\) · 50% accepted/,
  );
  assert.doesNotMatch(status, /probe.txt|Check the result|<!--pi-insistent:/);
  await session.reload();
  await session.prompt("/insistent status");
  assert.doesNotMatch(notices.at(-1)!, /Markers:|Last delegation/);
});

for (const [label, progress] of [
  ["one-line", "I will check `probe.txt` next."],
  ["two-line", "The write is complete.\nI will check `probe.txt` next."],
] as const) {
  test(`provider probe: consecutive idle Strata delegations, tool call then a ${label} progress update`, async (t) => {
    const { session, branch, notices, cwd } = await setup(t, [], undefined, true);
    const tags: string[] = [];
    const requests = await chatTransport(
      session,
      (n, tag) => {
        tags.push(tag);
        if (n === 1) return { content: `Write the probe.\n${tag}`, write: true };
        if (n === 3) return { content: `${progress}\n${tag}` };
        return { content: "Done." };
      },
      { provider: "strata-engine", id: "strata" },
    );
    await session.prompt("/insistent on");
    const send = (task: string) =>
      session.sendCustomMessage(delegation(task), { triggerTurn: true });
    await send("Write the probe");
    assert.equal(session.isIdle, true);
    await send("Check the probe");
    assert.equal(requests.length, 4);
    assert.equal(await readFile(join(cwd, "probe.txt"), "utf8"), "ok");
    assert.ok(tags[0] && tags[2]);
    assert.equal(tags[0], tags[1]);
    assert.equal(tags[2], tags[3]);
    assert.notEqual(tags[0], tags[2]);
    assert.equal(requests[3]!.at(-2)!.content, progress);
    assert.match(JSON.stringify(requests[3]!.at(-1)), /remaining: 9\./);
    assert.deepEqual(
      branch().flatMap((e) => (e.type === "custom_message" ? [e.customType] : [])),
      ["session-message", "session-message", CONTINUATION],
    );
    assert.doesNotMatch(JSON.stringify(branch()), /<!--pi-insistent:|Marker checks:/);
    await session.prompt("/insistent status");
    assert.match(
      notices.at(-1)!,
      /Last delegation: adaptive · 1\/10 continuations · settled/,
    );
    assert.match(notices.at(-1)!, /1 detected · 1 accepted · 0 rejected/);
    assert.match(
      notices.at(-1)!,
      /Marker checks: 2 · 1 absent · 0 mismatched · 0 malformed/,
    );
  });
}

test("provider probe: a previous delegation's marker is diagnosed without reuse or leakage into status", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  let previous = "";
  const requests = await chatTransport(
    session,
    (n, tag) => {
      if (n === 1) previous = tag;
      if (n === 2) return { content: `Private update.\n${previous}` };
      if (n === 3) return { content: `One.\nTwo.\nThree.\n${tag}` };
      return { content: "Done." };
    },
    { provider: "strata-engine", id: "strata" },
  );
  await session.prompt("/insistent on");
  const send = () =>
    session.sendCustomMessage(delegation("Check the task"), { triggerTurn: true });
  await send();
  await send();
  assert.equal(requests.length, 2);
  assert.ok(previous);
  assert.equal(session.getLastAssistantText(), `Private update.\n${previous}`);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /0 detected · 0 accepted · 0 rejected/);
  assert.match(
    notices.at(-1)!,
    /Marker checks: 1 · 0 absent · 1 mismatched · 0 malformed/,
  );
  assert.doesNotMatch(notices.at(-1)!, /Private update|pi-insistent:continue/);
  await send();
  assert.equal(requests.length, 4);
  assert.equal(requests[3]!.at(-2)!.content, "One.\nTwo.\nThree.");
  assert.equal(
    branch().filter((e) => e.type === "custom_message" && e.customType === CONTINUATION)
      .length,
    1,
  );
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /1 accepted · 0 rejected/);
  assert.match(
    notices.at(-1)!,
    /Marker checks: 2 · 1 absent · 0 mismatched · 0 malformed/,
  );
});

test("provider probe: flat Chat Completions replays the prefix across a continuation and tool batch, not after off", async (t) => {
  const { session, branch, notices } = await setup(t, [], undefined, true);
  const requests = await chatTransport(session, (n, tag) => {
    if (n === 1) return { content: `Check the file.\n${tag}` };
    if (n === 2) return { content: "Writing.", write: true };
    if (n === 3) return { content: `Verify the result.\n${tag}` };
    return { content: "Complete." };
  });
  await session.prompt("/insistent on");
  await session.prompt("Verify");
  assert.equal(requests.length, 4);
  for (let i = 1; i < requests.length; i++) {
    const prior = requests[i - 1]!;
    assert.deepEqual(requests[i]!.slice(0, prior.length), prior);
  }
  assert.match(
    JSON.stringify(requests[1]!.at(-1)),
    /Automatic continuations remaining: 9\./,
  );
  assert.match(
    JSON.stringify(requests[3]!.at(-1)),
    /Automatic continuations remaining: 8\./,
  );
  assert.equal(
    requests[3]!.filter((m) => JSON.stringify(m).includes("Files changed")).length,
    1,
  );
  await session.prompt("/insistent status");
  assert.match(
    notices.at(-1)!,
    /4 offered · 2 detected · 2 accepted · 0 rejected · 100% accepted/,
  );
  assert.doesNotMatch(
    JSON.stringify(branch()),
    /not user approval|Files changed|Time: |<!--pi-insistent:|deadline|Markers:|continuations remaining/,
  );
  await session.prompt("/insistent off");
  await session.prompt("New task");
  assert.equal(requests.length, 5);
  assert.doesNotMatch(
    JSON.stringify(requests.at(-1)),
    /Pi Insistent|Files changed|automated continuation|not user approval|<!--pi-insistent:/,
  );
});

test("provider probe: a request for approval, malformed marker and repeated progress all stop", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  const requests = await chatTransport(session, (n, tag) => ({
    content:
      [
        "I need approval before continuing.",
        `Example:\n${tag}\nExtra text.`,
        `Check output.\n${tag}`,
        `Check output.\n${tag}`,
      ][n - 1] ?? "Unexpected",
  }));
  await session.prompt("/insistent on");
  await session.prompt("First task");
  assert.equal(requests.length, 1);
  await session.prompt("Second task");
  assert.equal(requests.length, 2);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /1 detected · 0 accepted · 1 rejected \(format: 1\)/);
  assert.match(
    session.getLastAssistantText()!,
    /Example:\n<!--pi-insistent:.*\nExtra text/,
  );
  await session.prompt("Third task");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 4);
  assert.match(notices.at(-1)!, /1\/10 continuations · repeated update without progress/);
  assert.match(
    notices.at(-1)!,
    /1 accepted · 1 rejected \(repeated update without progress: 1\)/,
  );
  assert.equal(
    branch().filter((e) => e.type === "custom_message" && e.customType === CONTINUATION)
      .length,
    1,
  );
});

test("provider probe: Responses combines matched end_turn and commentary, honors final signals", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  const requests = await responsesTransport(session, [
    { end_turn: false },
    { phase: "commentary" },
    { phase: "commentary", end_turn: true },
    { phase: "final_answer", end_turn: false },
    {},
  ]);
  await session.prompt("/insistent on");
  await session.prompt("Check");
  assert.equal(requests.length, 3);
  assert.equal(session.getLastAssistantText(), "Report 3");
  assert.doesNotMatch(
    JSON.stringify(requests),
    /persistent_mode|current_time_reminder|"effort":"disabled"/,
  );
  assert.doesNotMatch(JSON.stringify(branch()), /endTurn|end_turn|<!--pi-insistent:/);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /endTurn 1 · commentary 1 · marker 0/);
  await session.prompt("Check again");
  assert.equal(requests.length, 4);
  await session.prompt("Done");
  assert.equal(requests.length, 5);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /endTurn 0 · commentary 0 · marker 0/);
});

test("provider probe: a Responses provider without IDs can use a marker but cannot supply correlated end_turn", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  const requests = await responsesTransport(session, [
    { noId: true, marker: true },
    { noId: true, end_turn: false },
  ]);
  await session.prompt("/insistent on");
  await session.prompt("Check");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 2);
  assert.equal(session.getLastAssistantText(), "Report 2");
  assert.match(notices.at(-1)!, /endTurn 0 · commentary 0 · marker 1/);
  assert.doesNotMatch(JSON.stringify(branch()), /endTurn|end_turn|<!--pi-insistent:/);
});

test("provider probe: Responses honors limit zero, and status is read-only mid-request", async (t) => {
  const { session, notices, branch } = await setup(t, []);
  const requests = await responsesTransport(session, [{ end_turn: false }]);
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 0");
  const transport = session.agent.streamFunction;
  session.agent.streamFunction = async (...args) => {
    const before = branch().length;
    await session.prompt("/insistent status");
    assert.equal(branch().length, before);
    assert.match(notices.at(-1)!, /Adaptive profile: Responses/);
    assert.match(notices.at(-1)!, /Requests prepared: 1 · guidance: 1/);
    assert.match(notices.at(-1)!, /0 offered · 0 detected/);
    assert.doesNotMatch(notices.at(-1)!, /private task/);
    return transport(...args);
  };
  await session.prompt("private task");
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests), /<!--pi-insistent:continue:/);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /0\/0 continuations · continuation limit reached/);
  assert.equal(
    branch().some((e) => e.type === "custom_message" && e.customType === CONTINUATION),
    false,
  );
});

function sampleWrite() {
  return answer("", {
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
}

for (const persistent of [false, true]) {
  test(
    "provider probe: a silent turn_end compaction stays outside " +
      (persistent ? "Astra Persistent" : "Astra guidance only"),
    async (t) => {
      const { session, cwd, contexts, notices } = await setup(
        t,
        [sampleWrite(), done()],
        (pi) => {
          pi.on("turn_end", ({ entries, toolResults }) => {
            if (!toolResults.length) return;
            return {
              entries: [
                ...entries,
                { type: "compaction", firstKeptEntryId: null, summary: "Saved state" },
              ],
            };
          });
        },
        true,
      );
      const astra = getBuiltinModel("openai-codex", "gpt-6.3-astra");
      const entry = {
        ...catalog.models[0],
        slug: astra.id,
        ...(persistent ? {} : { supported_reasoning_levels: [] }),
      };
      await writeFile(
        join(cwd, "models_cache.json"),
        JSON.stringify({ models: [entry] }),
      );
      await session.setModel(astra);
      await session.prompt("/insistent on");
      await session.prompt("Write a sample file");
      await session.prompt("/insistent status");
      assert.match(
        notices.at(-1)!,
        persistent ? /codex · persistent/ : /codex · guidance only/,
      );
      assert.equal(contexts.length, 2);
      assert.match(JSON.stringify(contexts[1]), /Saved state/);
      assert.doesNotMatch(
        JSON.stringify(contexts[1]),
        /After compaction|<!--pi-insistent:/,
      );
    },
  );
}

test("provider probe: a real Pi write triggers a verification reminder without an extra final answer", async (t) => {
  const { session, prompts, contexts, payloads, branch, cwd } = await setup(
    t,
    [sampleWrite(), answer("Written")],
    undefined,
    true,
  );
  await session.prompt("/insistent on");
  await session.prompt("Write a sample file");
  assert.equal(await readFile(join(cwd, "out.txt"), "utf8"), "sample");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1], prompts[0]);
  assert.equal(contexts[1]!.at(-2)!.role, "toolResult");
  assert.match(JSON.stringify(contexts[1]!.at(-1)), /not user approval.*Files changed/);
  assert.doesNotMatch(JSON.stringify(branch()), /Files changed|pi-insistent:checkpoint/);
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

test("disabling at settlement closes the proposal without resubmitting or erasing history", async (t) => {
  const { session, branch, notices } = await setup(
    t,
    [progress()],
    (pi) => {
      pi.on("agent_before_settle", async ({ continue: proposed }) => {
        if (!proposed) return;
        await session.prompt("/insistent off");
        return { continue: false };
      });
    },
    false,
    "after",
  );
  await session.prompt("/insistent on");
  await session.prompt("Check");
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Last prompt: adaptive · 0\/10 continuations · disabled/);
  assert.match(
    notices.at(-1)!,
    /Proposed: 1 · resume observed: 0 · reply observed: 0 · unconfirmed: 0 · not observed: 1/,
  );
  const saved = branch().filter(
    (e) => e.type === "custom_message" && e.customType === CONTINUATION,
  );
  assert.equal(saved.length, 1);
  assert.doesNotMatch(
    JSON.stringify(saved),
    /remaining|Reserved|observed|<!--pi-insistent:/,
  );
});

for (const reason of ["compaction failed", "model changed", "branch changed"] as const) {
  test(`a pending Adaptive proposal closes before the next task when the run ends with "${reason}"`, async (t) => {
    let closed = false;
    const { session, handlers, notices, prompts } = await setup(
      t,
      [progress(), progress(), done()],
      (pi) => {
        pi.on("agent_before_settle", async (event, ctx) => {
          if (!event.continue || closed) return;
          closed = true;
          if (reason === "compaction failed") {
            await session.extensionRunner.emit({
              type: "session_compact_failed",
              reason: "threshold",
              fromExtension: false,
              willRetry: false,
              aborted: false,
            });
          } else if (reason === "model changed") {
            await session.extensionRunner.emit({
              type: "model_select",
              source: "set",
              previousModel: ctx.model,
              model: getBuiltinModel("anthropic", "claude-sonnet-4-6"),
            });
          } else {
            await session.extensionRunner.emit({
              type: "session_tree",
              oldLeafId: null,
              newLeafId: ctx.sessionManager.getLeafId(),
            });
          }
          return { continue: false };
        });
      },
      false,
      "after",
    );
    await session.prompt("/insistent on");
    await session.prompt("First");
    assert.ok(closed);
    assert.equal(prompts.length, 1);
    assert.equal(handlers().get("agent_before_settle")?.length ?? 0, 0);
    await session.prompt("/insistent status");
    const status = notices.at(-1)!;
    if (reason === "branch changed") assert.doesNotMatch(status, /Last prompt|Proposed:/);
    else {
      assert.ok(status.includes(reason), status);
      assert.match(status, /Proposed: 1 · resume observed: 0 .*not observed: 1/);
    }
    await session.prompt("Second");
    await session.prompt("/insistent status");
    assert.equal(prompts.length, 3);
    assert.match(
      notices.at(-1)!,
      /Proposed: 1 · resume observed: 1 · reply observed: 1 · unconfirmed: 0 · not observed: 0/,
    );
  });
}

test("handlers snapshotted for an old run cannot affect the next delegation", async (t) => {
  const { session, handlers, prompts, notices } = await setup(t, [
    done(),
    progress(),
    done(),
  ]);
  const transport = session.agent.streamFunction;
  let previous: ((...args: unknown[]) => Promise<unknown>) | undefined;
  session.agent.streamFunction = async (...args) => {
    if (!prompts.length) previous = handlers().get("agent_settled")?.[0];
    else if (prompts.length === 1) {
      assert.ok(previous);
      await previous(
        { type: "agent_settled", aborted: true },
        session.extensionRunner.createContext(),
      );
    }
    return transport(...args);
  };
  await session.prompt("/insistent on");
  await session.prompt("First");
  assert.equal(handlers().get("agent_settled")?.length ?? 0, 0);
  await session.sendCustomMessage(delegation("Second"), { triggerTurn: true });
  assert.equal(prompts.length, 3);
  assert.equal(session.getLastAssistantText(), "Finished");
  await session.prompt("/insistent status");
  assert.match(
    notices.at(-1)!,
    /Last delegation: adaptive · 1\/10 continuations · settled/,
  );
  assert.equal(session.extensionRunner.hasHandlers("agent_before_settle"), false);
});

const strata = { provider: "strata-engine", id: "strata" };

test("provider probe: a follow-up queued during settlement takes priority over a valid marker", async (t) => {
  let queued = false;
  const { session, branch, notices } = await setup(t, [], (pi) => {
    pi.on("agent_before_settle", () => {
      if (queued) return;
      queued = true;
      pi.sendUserMessage("New instructions", { deliverAs: "followUp" });
    });
  });
  const requests = await chatTransport(
    session,
    (n, tag) => ({ content: n === 1 ? `Checking\n${tag}` : "Updated" }),
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("First");
  assert.equal(queued, true);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1]!.at(-1)), /New instructions/);
  assert.doesNotMatch(
    JSON.stringify(requests[1]),
    /pi-insistent:continue|automated continuation/,
  );
  assert.equal(
    branch().some((e) => e.type === "custom_message" && e.customType === CONTINUATION),
    false,
  );
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /steering or follow-up/);
  assert.match(notices.at(-1)!, /Proposed: 0 · resume observed: 0/);
  assert.equal(session.getLastAssistantText(), "Updated");
});

for (const notified of [false, true])
  for (const variant of ["plain", "state", "summary", "tokens", "time"] as const) {
    if (notified && variant === "state") continue;
    const match = variant === "plain" || variant === "state";
    const source = notified ? "session_compact" : "turn_end";
    test(`provider probe: match the committed summary after ${source} (${variant})`, async (t) => {
      let notifications = 0;
      let inserted = false;
      const { session, branch, notices } = await setup(
        t,
        [],
        (pi) => {
          pi.on("session_compact", () => {
            notifications++;
          });
          if (notified)
            pi.on("session_before_compact", ({ preparation, branchEntries }) => {
              const last = branchEntries.at(-1);
              assert.ok(last?.type === "custom" && last.customType === "test-state");
              return {
                compaction: {
                  firstKeptEntryId: last.id,
                  tokensBefore: preparation.tokensBefore,
                  summary: "Kept state",
                },
              };
            });
          pi.on("context_with_system", ({ messages }) => {
            if (match) return;
            return {
              messages: messages.map((m) => {
                if (m.role !== "compactionSummary") return m;
                if (variant === "summary") return { ...m, summary: "Other state" };
                if (variant === "tokens")
                  return { ...m, tokensBefore: m.tokensBefore + 1 };
                return { ...m, timestamp: m.timestamp + 1 };
              }),
            };
          });
          pi.on("turn_end", ({ entries }) => {
            if (inserted) return;
            inserted = true;
            const state = { type: "custom" as const, customType: "test-state", data: 1 };
            if (notified) return { entries: [...entries, state] };
            return {
              entries: [
                ...entries,
                { type: "compaction", firstKeptEntryId: null, summary: "Kept state" },
                ...(variant === "state" ? [state] : []),
              ],
            };
          });
        },
        true,
        match ? "after" : "before",
      );
      if (notified)
        session.settingsManager.getCompactionSettings = () => ({
          enabled: inserted && notifications === 0,
          reserveTokens: 128000,
          keepRecentTokens: 1,
        });
      const requests = await chatTransport(
        session,
        (n) => (n === 1 ? { content: "", write: true } : { content: "Finished" }),
        strata,
      );
      await session.prompt("/insistent on");
      await session.prompt("/insistent limit 0");
      await session.prompt("Do the work");
      assert.equal(notifications, Number(notified));
      assert.equal(requests.length, 2);
      assert.equal(branch().filter((e) => e.type === "compaction").length, 1);
      const expected = variant === "summary" ? /Other state/ : /Kept state/;
      assert.match(JSON.stringify(requests[1]), expected);
      assert.equal(
        JSON.stringify(requests[1]).match(/After compaction/g)?.length ?? 0,
        Number(match || notified),
      );
      // Respect the selected cut, including on limit zero. Compaction must
      // not reintroduce a tool ledger or the discarded call and its details.
      assert.doesNotMatch(
        JSON.stringify(requests[1]),
        /write=1\/0|probe_write|probe\.txt/,
      );
      assert.doesNotMatch(JSON.stringify(branch()), /After compaction|<!--pi-insistent:/);
      await session.prompt("/insistent status");
      assert.match(notices.at(-1)!, /Proposed: 0/);
      await session.prompt("A new task");
      assert.equal(requests.length, 3);
      assert.match(JSON.stringify(requests[2]), expected);
      assert.doesNotMatch(
        JSON.stringify(requests[2]),
        /After compaction|<!--pi-insistent:/,
      );
    });
  }

for (const withMessage of [false, true]) {
  test(`provider probe: match a silent compaction behind metadata (intervening message ${withMessage})`, async (t) => {
    const { session, branch, contexts } = await setup(
      t,
      [sampleWrite(), done()],
      (pi) => {
        pi.on("turn_end", ({ entries, toolResults }, ctx) => {
          if (!toolResults.length) return;
          const last = ctx.sessionManager.getLeafEntry();
          assert.ok(last?.type === "message" && last.message.role === "toolResult");
          return {
            entries: [
              ...entries,
              {
                type: "compaction",
                firstKeptEntryId: last.parentId,
                summary: "Saved state",
              },
              {
                type: "context_edit",
                targetId: last.id,
                replacement: { content: "Edited result" },
              },
              ...(withMessage
                ? [
                    {
                      type: "custom_message" as const,
                      customType: "notice",
                      display: false,
                      content: "Model input",
                    },
                  ]
                : []),
            ],
          };
        });
        pi.on("turn_start", (_, ctx) => {
          const cut = ctx.sessionManager
            .getBranch()
            .findLast((e) => e.type === "compaction");
          if (!cut) return;
          pi.setLabel(cut.id, "Checkpoint");
          pi.setSessionName("Example");
          pi.appendUsage({
            kind: "test",
            provider: "local",
            model: "test",
            usage: done().usage,
          });
          pi.setThinkingLevel(pi.getThinkingLevel() === "high" ? "low" : "high");
        });
      },
      true,
    );
    await session.prompt("/insistent on");
    await session.prompt("Do the work");
    assert.equal(contexts.length, 2);
    const saved = branch();
    const cut = saved.findLastIndex((entry) => entry.type === "compaction");
    assert.ok(cut >= 0);
    const after = saved.slice(cut + 1, -1).map((entry) => entry.type);
    assert.deepEqual(after, [
      "context_edit",
      ...(withMessage ? ["custom_message"] : []),
      "label",
      "session_info",
      "usage",
      "thinking_level_change",
    ]);
    const projected = JSON.stringify(contexts[1]);
    assert.match(projected, /Saved state/);
    assert.match(projected, /Edited result/);
    assert.equal(projected.includes("Model input"), withMessage);
    assert.equal(projected.match(/After compaction/g)?.length ?? 0, Number(!withMessage));
    assert.doesNotMatch(JSON.stringify(saved), /After compaction/);
  });
}

for (const notificationTurn of [2, 3]) {
  test(`provider probe: a tool and a controlled compaction keep the Strata marker and the last available slot (notification on turn ${notificationTurn})`, async (t) => {
    let turn = 0;
    const { session, branch, notices } = await setup(
      t,
      [],
      (pi) => {
        pi.on("turn_end", ({ entries }) => {
          if (turn !== 1) return;
          return {
            entries: [
              ...entries,
              { type: "compaction", firstKeptEntryId: null, summary: "Saved state" },
            ],
          };
        });
        pi.on("turn_start", async () => {
          if (++turn !== notificationTurn) return;
          const compactionEntry = branch().findLast((e) => e.type === "compaction");
          assert.ok(compactionEntry);
          await session.extensionRunner.emit({
            type: "session_compact",
            compactionEntry,
            fromExtension: true,
            reason: "threshold",
            willRetry: false,
          });
        });
      },
      true,
    );
    const tags: string[] = [];
    const requests = await chatTransport(
      session,
      (n, tag) => {
        tags.push(tag);
        if (n === 1) return { content: "", write: true };
        return { content: n === 2 ? `Check\n${tag}` : "Verified" };
      },
      strata,
    );
    await session.prompt("/insistent on");
    await session.prompt("/insistent limit 1");
    await session.prompt("Begin");
    assert.equal(turn, 3);
    assert.ok(tags[0]);
    assert.deepEqual(tags, [tags[0], tags[0], ""]);
    assert.equal(requests.length, 3);
    assert.match(JSON.stringify(requests[1]), /Saved state/);
    assert.equal(JSON.stringify(requests[1]).match(/After compaction/g)?.length, 1);
    for (const request of requests.slice(1))
      assert.doesNotMatch(JSON.stringify(request), /write=1\/0|probe_write|probe\.txt/);
    assert.match(JSON.stringify(requests[2]!.at(-1)), /remaining: 0/);
    assert.equal(session.getLastAssistantText(), "Verified");
    assert.doesNotMatch(JSON.stringify(branch()), /After compaction|<!--pi-insistent:/);
    await session.prompt("/insistent status");
    assert.match(notices.at(-1)!, /Proposed: 1 · resume observed: 1 · reply observed: 1/);
    assert.match(notices.at(-1)!, /checkpoints: 1\b/);
    assert.doesNotMatch(JSON.stringify(requests[2]!.at(-1)), /After compaction/);
    assert.match(notices.at(-1)!, /Reserved: 1\/1/);
  });
}

for (const retain of [false, true])
  for (const replace of [false, true]) {
    test(`provider probe: a retry after a silent compaction uses the matching summary (retained tool ${retain}, replaced ${replace})`, async (t) => {
      let retry = false;
      const { session, branch, notices } = await setup(
        t,
        [],
        (pi) => {
          pi.on("turn_end", ({ toolResults, entries }, ctx) => {
            if (!toolResults.length) return;
            const last = ctx.sessionManager.getLeafEntry();
            assert.ok(last?.type === "message" && last.message.role === "toolResult");
            return {
              entries: [
                ...entries,
                {
                  type: "compaction",
                  firstKeptEntryId: retain ? last.parentId : null,
                  summary: "First summary",
                },
              ],
            };
          });
          pi.on("context_with_system", ({ messages }) => {
            if (!retry || !replace) return;
            return {
              messages: messages.map((m) =>
                m.role === "compactionSummary" ? { ...m, summary: "New summary" } : m,
              ),
            };
          });
        },
        true,
      );
      session.setAutoRetryEnabled(true);
      const requests = await chatTransport(
        session,
        (n) => {
          if (n === 1) return { content: "", write: true };
          if (n === 2) {
            retry = true;
            return { content: "", status: 503 };
          }
          return { content: "Done" };
        },
        strata,
      );
      await session.prompt("/insistent on");
      await session.prompt("First");
      assert.equal(requests.length, 3);
      assert.match(JSON.stringify(requests[1]), /After compaction/);
      assert.match(JSON.stringify(requests[1]), /First summary/);
      for (const request of requests.slice(1))
        assert.equal(request.filter((m) => m.role === "tool").length, Number(retain));
      if (replace) {
        assert.match(JSON.stringify(requests[2]), /New summary/);
        assert.doesNotMatch(
          JSON.stringify(requests[2]),
          /After compaction|Files changed/,
        );
      } else assert.deepEqual(requests[2], requests[1]);
      assert.doesNotMatch(JSON.stringify(branch()), /After compaction|New summary/);
      await session.prompt("/insistent status");
      assert.match(notices.at(-1)!, /Proposed: 0/);
    });
  }

test("provider probe: two identical summaries are separate compactions but a retry only replays the second", async (t) => {
  let armed = false;
  let notifications = 0;
  let second: SessionCompactEvent | undefined;
  let repeated = false;
  const { session, branch, notices } = await setup(
    t,
    [],
    (pi) => {
      pi.on("context_with_system", async ({ messages }) => {
        if (notifications !== 2 || repeated) return;
        repeated = true;
        // Pi may have reported the first entry again. Replay that exact event.
        assert.ok(second);
        await session.extensionRunner.emit(second);
        const reprojected = await session.extensionRunner.emitContext(
          structuredClone(messages),
        );
        assert.deepEqual(reprojected, messages);
      });
      pi.on("message_end", ({ message }) => {
        if (message.role === "toolResult") armed = true;
      });
      pi.on("session_before_compact", ({ preparation }) => ({
        compaction: {
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          summary: "Same state",
        },
      }));
      pi.on("session_compact", (event) => {
        armed = false;
        notifications++;
        if (notifications === 2) second = event;
      });
    },
    true,
    "after",
  );
  session.setAutoRetryEnabled(true);
  session.settingsManager.getCompactionSettings = () => ({
    enabled: armed,
    reserveTokens: 128000,
    keepRecentTokens: 1,
  });
  const requests = await chatTransport(
    session,
    (n) => {
      if (n === 1 || n === 3) return { content: "", write: true };
      if (n === 4) return { content: "", status: 503 };
      return { content: "Done" };
    },
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("First");
  await session.prompt("Second");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 5);
  assert.equal(notifications, 3);
  assert.ok(repeated);
  assert.equal(branch().filter((e) => e.type === "compaction").length, 2);
  assert.match(JSON.stringify(requests[1]), /After compaction/);
  assert.match(JSON.stringify(requests[3]), /After compaction/);
  assert.match(JSON.stringify(requests[3]), /Files changed/);
  assert.deepEqual(requests[4], requests[3]);
  assert.match(notices.at(-1)!, /checkpoints: 1\b/);
  assert.match(notices.at(-1)!, /Proposed: 0/);
});

test("provider probe: an assignment from agent_settled is deferred and gets a fresh window after a recap", async (t) => {
  let first = true;
  const { session, handlers, notices } = await setup(t, [], (pi) => {
    pi.on("agent_settled", () => {
      if (!first) return;
      first = false;
      pi.appendEntry("recap", { ready: true });
      pi.sendMessage(delegation("Review"), { triggerTurn: true });
    });
  });
  const tags: string[] = [];
  const requests = await chatTransport(
    session,
    (n, tag) => {
      tags.push(tag);
      return { content: n === 2 ? `Check\n${tag}` : "Done" };
    },
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("First");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 3);
  assert.ok(tags[0] && tags[1]);
  assert.notEqual(tags[0], tags[1]);
  assert.equal(tags[1], tags[2]);
  assert.match(
    notices.at(-1)!,
    /Last delegation: adaptive · 1\/10 continuations · settled/,
  );
  for (const name of [
    "message_start",
    "message_end",
    "agent_start",
    "agent_settled",
    "context_with_system",
    "agent_before_settle",
    "provider_stream_event",
    "after_provider_response",
  ])
    assert.equal(handlers().get(name)?.length ?? 0, 0, name);
});

for (const timing of ["before_agent_start", "after tool", "retry"] as const) {
  test(`provider probe: queued delegation during ${timing} disarms the original run`, async (t) => {
    let sent = false;
    let enqueue!: () => void;
    const { session, notices, handlers } = await setup(
      t,
      [],
      (pi) => {
        enqueue = () => {
          if (sent) return;
          sent = true;
          pi.sendMessage(delegation("Follow-up"), {
            deliverAs: "followUp",
            triggerTurn: true,
          });
        };
        if (timing === "before_agent_start") pi.on("before_agent_start", enqueue);
        if (timing === "after tool")
          pi.on("message_end", ({ message }) => {
            if (message.role === "toolResult") enqueue();
          });
      },
      true,
    );
    if (timing === "retry") {
      session.setAutoRetryEnabled(true);
      session.subscribe((e) => {
        if (e.type === "auto_retry_start") enqueue();
      });
    }
    const tags: string[] = [];
    const requests = await chatTransport(
      session,
      (n, tag) => {
        tags.push(tag);
        if (timing === "retry" && n === 1) return { content: "", status: 503 };
        if (timing === "after tool" && n === 1)
          return { content: `Write\n${tag}`, write: true };
        return { content: "Ordinary reply" };
      },
      strata,
    );
    await session.prompt("/insistent on");
    await session.sendCustomMessage(delegation("First"), { triggerTurn: true });
    await session.prompt("/insistent status");
    assert.ok(sent);
    assert.ok(tags[0]);
    assert.equal(tags.at(-1), "");
    assert.equal(new Set(tags.filter(Boolean)).size, 1);
    assert.doesNotMatch(
      JSON.stringify(requests.at(-1)![0]),
      /Pi Insistent|<!--pi-insistent:/,
    );
    assert.match(notices.at(-1)!, /0\/10 continuations · steering or follow-up/);
    assert.equal(handlers().get("agent_before_settle")?.length ?? 0, 0);
  });
}

test("provider probe: split Strata deltas reconstruct one record, ignore reasoning, and keep the original deadline on retry", async (t) => {
  const { session, notices, branch } = await setup(t, []);
  session.setAutoRetryEnabled(true);
  const requests = await chatTransport(
    session,
    (n, tag) => {
      if (n === 1)
        return {
          content: "",
          id: "shared",
          chunks: [
            { delta: { role: "assistant", content: "One.\r" } },
            { delta: { content: "\nTwo.\r\n\r\nThree.\r\n" + tag.slice(0, 7) } },
            { delta: { content: tag.slice(7) + "</thi" } },
            { delta: { content: "nk>" }, finish: "stop" },
          ],
        };
      if (n === 2) return { content: "", status: 503 };
      return {
        content: "",
        id: "shared",
        chunks: [
          { delta: { reasoning_content: `Do not use.\n${tag}` } },
          { delta: { content: "Finished" }, finish: "stop" },
        ],
      };
    },
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("Verify");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], requests[1]);
  assert.equal(
    requests[1]!.find((m) => m.role === "assistant")?.content,
    "One.\nTwo.\nThree.",
  );
  assert.equal(session.getLastAssistantText(), "Finished");
  assert.match(notices.at(-1)!, /Proposed: 1 · resume observed: 1 · reply observed: 1/);
  assert.match(notices.at(-1)!, /1 detected · 1 accepted/);
  assert.equal(
    branch().filter((e) => e.type === "custom_message" && e.customType === CONTINUATION)
      .length,
    1,
  );
});

test("provider probe: eight consecutive Strata deliveries isolate markers, reports and a user correction", async (t) => {
  let task = 0;
  let step = 0;
  const { session, notices, handlers } = await setup(
    t,
    [],
    (pi) => {
      pi.on("message_end", ({ message }) => {
        if (message.role === "assistant" && task === 7 && step === 1)
          pi.sendUserMessage("Cancel", { deliverAs: "steer" });
      });
    },
    true,
  );
  const seen = new Set<string>();
  let old = "";
  const requests = await chatTransport(
    session,
    (_, tag) => {
      if (++step > 1) {
        if (task === 7) assert.equal(tag, "");
        return { content: "Done" };
      }
      if (task === 6) {
        assert.equal(tag, "");
        return { content: "Report" };
      }
      assert.ok(tag && !seen.has(tag));
      seen.add(tag);
      const previous = old;
      old = tag;
      if (task === 2) return { content: `Stale.\n${previous}` };
      if (task === 3) return { content: "Broken.\n<!--pi-insistent:continue:bad-->" };
      if (task === 4) return { content: `One.\nTwo.\nThree.\n${tag}` };
      if (task === 5) return { content: `Write.\n${tag}`, write: true };
      return { content: `Next.\n${tag}` };
    },
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("/insistent limit 1");
  for (task = 1; task <= 8; task++) {
    step = 0;
    const before = requests.length;
    await session.sendCustomMessage(
      delegation(task === 6 ? "done: reporting" : `Task ${task}`),
      { triggerTurn: true },
    );
    await session.prompt("/insistent status");
    const status = notices.at(-1)!;
    assert.equal(requests.length - before, [2, 3, 6].includes(task) ? 1 : 2);
    if (task === 6) {
      assert.doesNotMatch(JSON.stringify(requests.at(-1)![0]), /Pi Insistent/);
      assert.match(status, /Last trigger: no run/);
      assert.doesNotMatch(status, /Markers:|Last delegation/);
    } else {
      const expected = Number([1, 4, 8].includes(task));
      assert.ok(status.includes(`Last delegation: adaptive · ${expected}/1`), status);
      assert.ok(
        status.includes(`Proposed: ${expected} · resume observed: ${expected}`),
        status,
      );
      if (task === 2) assert.match(status, /1 mismatched/);
      if (task === 3) assert.match(status, /1 malformed/);
      if (task === 5) assert.match(status, /tool call: 1/);
      if (task === 7) assert.match(status, /steering or follow-up/);
    }
    assert.equal(handlers().get("provider_stream_event")?.length ?? 0, 0);
    assert.equal(handlers().get("agent_before_settle")?.length ?? 0, 0);
    session.sessionManager.appendCustomEntry("recap", { ready: true });
  }
  assert.equal(seen.size, 7);
});

for (const field of [
  "strata_rejected_tool_calls",
  "strata_unread_tool_markup",
] as const) {
  test(`provider probe: Strata Responses blocks a marker with ${field} on the completed response`, async (t) => {
    const { session, branch, notices } = await setup(t, []);
    const rejected = Number(field === "strata_rejected_tool_calls");
    const extra = {
      [field]: rejected ? [{ name: "private-name" }] : { reason: "cut_off", chars: 0 },
    };
    const requests = await responsesTransport(
      session,
      [{ marker: true, extra }, {}],
      strata,
    );
    await session.prompt("/insistent on");
    await session.prompt("Verify");
    await session.prompt("/insistent status");
    assert.equal(requests.length, 1);
    assert.equal(session.getLastAssistantText(), "Report 1");
    const status = notices.at(-1)!;
    assert.match(status, /Adaptive profile: Responses/);
    assert.match(status, /Proposed: 0/);
    assert.match(status, /1 rejected \(Strata tool signal: 1\)/);
    assert.ok(
      status.includes(
        `Strata: ${rejected} rejected calls · ${1 - rejected} unread markup (affected replies)`,
      ),
    );
    assert.doesNotMatch(
      JSON.stringify([branch(), status]),
      /strata_rejected|strata_unread|private-name|cut_off|<!--pi-insistent:/,
    );
    const next = await responsesTransport(session, [{ marker: true }, {}], strata);
    await session.prompt("New task");
    await session.prompt("/insistent status");
    assert.equal(next.length, 2);
    assert.equal(session.getLastAssistantText(), "Report 2");
    assert.match(notices.at(-1)!, /Proposed: 1 · resume observed: 1 · reply observed: 1/);
    assert.match(notices.at(-1)!, /Strata: 0 rejected calls · 0 unread markup/);
  });

  for (const marked of [false, true]) {
    test(`provider probe: final ${field}, ${marked ? "with" : "without"} marker`, async (t) => {
      const { session, branch, notices } = await setup(t, []);
      const detail =
        field === "strata_rejected_tool_calls"
          ? [
              { name: "private-name", reason: "undeclared" },
              { name: "other-private-name" },
            ]
          : { reason: "cut_off", chars: 123 };
      const requests = await chatTransport(
        session,
        (n, tag) =>
          n === 1
            ? {
                content: "",
                chunks: [
                  {
                    delta: {
                      role: "assistant",
                      content: marked ? `Check\n${tag}` : "Check",
                    },
                  },
                  { delta: {}, finish: "stop", extra: { [field]: detail } },
                ],
              }
            : { content: "Unexpected" },
        strata,
      );
      await session.prompt("/insistent on");
      await session.prompt("Verify");
      await session.prompt("/insistent status");
      assert.equal(requests.length, 1);
      const status = notices.at(-1)!;
      const rejected = Number(field === "strata_rejected_tool_calls");
      assert.ok(
        status.includes(
          `Strata: ${rejected} rejected calls · ${1 - rejected} unread markup (affected replies)`,
        ),
        status,
      );
      assert.match(status, /Proposed: 0/);
      if (marked)
        assert.match(
          status,
          /1 detected · 0 accepted · 1 rejected \(Strata tool signal: 1\)/,
        );
      assert.equal(session.getLastAssistantText(), "Check");
      assert.doesNotMatch(
        JSON.stringify([branch(), status]),
        /strata_rejected|strata_unread|private-name|cut_off|<!--pi-insistent:/,
      );
    });
  }
}

const compactCall =
  "<tool_call><function=unavailable><parameter=q>example</parameter></function></tool_call>";

for (const api of ["Chat", "Responses"]) {
  test(`provider probe: Strata ${api} blocks a marker next to a standalone tool block without a warning`, async (t) => {
    const { session, branch, notices } = await setup(t, []);
    const text = `Checking.\n${compactCall}`;
    const requests =
      api === "Chat"
        ? await chatTransport(
            session,
            (n, tag) => ({ content: n === 1 ? `${text}\n${tag}` : "Extra" }),
            strata,
          )
        : await responsesTransport(session, [{ marker: true, text }, {}], strata);
    await session.prompt("/insistent on");
    await session.prompt("Verify");
    await session.prompt("/insistent status");
    assert.equal(requests.length, 1);
    assert.equal(session.getLastAssistantText(), text);
    assert.doesNotMatch(
      JSON.stringify(branch()),
      /<!--pi-insistent:|pi-insistent:continue/,
    );
    const status = notices.at(-1)!;
    assert.match(status, /Proposed: 0 · resume observed: 0/);
    assert.match(status, /1 detected · 0 accepted · 1 rejected \(Strata tool block: 1\)/);
    assert.match(status, /Strata: 0 rejected calls · 0 unread markup/);
    assert.doesNotMatch(status, /unavailable|example/);
  });
}

test("provider probe: a standalone Strata tool block never double-counts a provider warning", async (t) => {
  const { session, notices } = await setup(t, []);
  await session.prompt("/insistent on");
  const text = "  <tool_call>\r\n<function=x></function>\r\n</tool_call>";
  for (const warned of [false, true]) {
    const extra = warned ? { strata_rejected_tool_calls: [{ name: "x" }] } : {};
    const requests = await responsesTransport(
      session,
      [{ marker: true, text, extra }],
      strata,
    );
    await session.prompt("Verify");
    await session.prompt("/insistent status");
    assert.equal(requests.length, 1);
    const status = notices.at(-1)!;
    const reason = warned ? "Strata tool signal" : "Strata tool block";
    assert.ok(status.includes(`1 rejected (${reason}: 1)`), status);
    assert.ok(status.includes(`Strata: ${Number(warned)} rejected calls`), status);
  }
});

test("provider probe: standalone Strata tool blocks only veto fallback on the matching profile", async (t) => {
  const { session, notices } = await setup(t, []);
  await session.prompt("/insistent on");
  for (const [target, text, fields, signal] of [
    [{ ...strata, provider: "other" }, compactCall, {}, "marker"],
    [{ ...strata, id: "other" }, compactCall, {}, "marker"],
    [strata, `Checking ${compactCall} rendering.`, {}, "marker"],
    [strata, "Checking the <tool_call> syntax.", {}, "marker"],
    [strata, compactCall, { end_turn: false }, "endTurn"],
    [strata, compactCall, { phase: "commentary" }, "commentary"],
  ] as const) {
    const requests = await responsesTransport(
      session,
      [{ text, marker: true, ...fields }, {}],
      target,
    );
    await session.prompt("Check");
    await session.prompt("/insistent status");
    assert.equal(requests.length, 2);
    assert.ok(notices.at(-1)!.includes(`${signal} 1`));
    assert.doesNotMatch(notices.at(-1)!, /Strata tool block/);
  }
});

test("provider probe: Strata Responses warnings require the exact target and an ID, and only veto fallback markers", async (t) => {
  const { session, notices } = await setup(t, []);
  await session.prompt("/insistent on");
  const extra = { strata_unread_tool_markup: { reason: "cut_off", chars: 0 } };
  for (const [target, fields, signal] of [
    [{ ...strata, provider: "other" }, {}, "marker"],
    [{ ...strata, id: "other" }, {}, "marker"],
    [strata, { noId: true }, "marker"],
    [strata, { end_turn: false }, "endTurn"],
    [strata, { phase: "commentary" }, "commentary"],
  ] as const) {
    const requests = await responsesTransport(
      session,
      [{ marker: true, extra, ...fields }, {}],
      target,
    );
    await session.prompt("Check");
    await session.prompt("/insistent status");
    const status = notices.at(-1)!;
    assert.equal(requests.length, 2);
    assert.ok(status.includes(`${signal} 1`), status);
    if (target !== strata) assert.doesNotMatch(status, /Strata:/);
    else if ("noId" in fields) assert.doesNotMatch(status, /1 unread markup/);
    else assert.match(status, /1 unread markup/);
  }
});

test("provider probe: multiple Responses text items never combine into one marker record", async (t) => {
  const { session, notices } = await setup(t, []);
  const requests = await responsesTransport(session, [{ splitMarker: true }]);
  await session.prompt("/insistent on");
  await session.prompt("Verify");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 1);
  assert.match(notices.at(-1)!, /multiple text blocks: 1/);
  assert.match(session.getLastAssistantText()!, /<!--pi-insistent:/);
});

test("provider probe: a broken tool delta and a suffix never authorize an Insistent retry", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  let cut = false;
  const requests = await chatTransport(
    session,
    (n, tag) => {
      if (n === 1)
        return {
          content: "",
          chunks: [
            { delta: { content: "Check\r\n" + tag } },
            { delta: { content: "unexpected" }, finish: "stop" },
          ],
        };
      if (!cut) {
        cut = true;
        return {
          content: "",
          chunks: [
            { delta: { content: "Check\n" + tag } },
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "cut",
                    type: "function",
                    function: { name: "unavailable", arguments: '{"key":' },
                  },
                ],
              },
              finish: "length",
            },
          ],
        };
      }
      return { content: "Done" };
    },
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("First");
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /suffix: 1/);
  assert.equal(requests.length, 1);
  await session.prompt("Second");
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Proposed: 0/);
  assert.equal(
    branch().some((e) => e.type === "custom_message" && e.customType === CONTINUATION),
    false,
  );
});

test("provider probe: earlier handlers cannot discard a Strata stream ID to authorize a marker", async (t) => {
  const { session, notices } = await setup(t, [], (pi) => {
    pi.on("message_end", ({ message }) => {
      if (message.role !== "assistant" || !message.responseId) return;
      const copy = { ...message };
      delete copy.responseId;
      return { message: copy };
    });
  });
  const requests = await chatTransport(
    session,
    (n, tag) => ({
      content: n === 1 ? `Working\n${tag}` : "Unexpected",
    }),
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("Verify");
  await session.prompt("/insistent status");
  assert.equal(requests.length, 1);
  assert.equal(session.getLastAssistantText(), "Working");
  assert.match(notices.at(-1)!, /1 uncorrelated/);
});

test("provider probe: Strata diagnostics accumulate once per reply and a foreign chunk cannot erase a veto", async (t) => {
  const { session, notices } = await setup(t, []);
  const calls = { strata_rejected_tool_calls: [{ name: "unavailable" }] };
  const markup = { strata_unread_tool_markup: { reason: "cut_off" } };
  const requests = await chatTransport(
    session,
    (n, tag) =>
      n === 1
        ? {
            content: "",
            chunks: [
              { delta: { content: `Checking\n${tag}` } },
              { delta: {}, finish: "stop", extra: calls },
              { delta: {}, finish: "stop", extra: calls },
              { delta: {}, finish: "stop", extra: markup },
              { delta: {}, finish: "stop", id: "another", extra: calls },
            ],
          }
        : { content: "Unexpected" },
    strata,
  );
  await session.prompt("/insistent on");
  await session.prompt("Verify");
  await session.prompt("/insistent status");
  const status = notices.at(-1)!;
  assert.equal(requests.length, 1);
  assert.equal(session.getLastAssistantText(), "Checking");
  assert.match(status, /Strata: 1 rejected calls · 1 unread markup/);
  assert.match(status, /Strata tool signal: 1/);
  assert.match(status, /1 uncorrelated/);
  assert.doesNotMatch(status, /unavailable|cut_off|another/);
});

for (const kind of [
  "foreign ID",
  "non-final",
  "other chat",
  "reused ID",
  "no ID",
] as const) {
  test(`provider probe: Strata diagnostics stay local to the final correlated chunk — ${kind}`, async (t) => {
    const { session, notices } = await setup(t, []);
    const extra = { strata_unread_tool_markup: { reason: "cut_off", chars: 0 } };
    const requests = await chatTransport(
      session,
      (n, tag) => {
        if (kind === "no ID")
          return { content: n === 1 ? `Next\n${tag}` : "Done", id: null };
        if (kind === "reused ID" && n === 1)
          return {
            content: "",
            id: "same",
            chunks: [{ delta: { content: "Plain" }, finish: "stop", extra }],
          };
        if (n > (kind === "reused ID" ? 2 : 1)) return { content: "Done" };
        return {
          content: "",
          id: "same",
          chunks: [
            {
              delta: { content: `Next\n${tag}` },
              extra: kind === "non-final" ? extra : undefined,
            },
            {
              delta: {},
              finish: "stop",
              id: kind === "foreign ID" ? "foreign" : "same",
              extra: kind === "other chat" || kind === "foreign ID" ? extra : undefined,
            },
          ],
        };
      },
      kind === "other chat" ? { ...strata, provider: "local" } : strata,
    );
    await session.prompt("/insistent on");
    if (kind === "reused ID") await session.prompt("Before");
    await session.prompt("Check");
    await session.prompt("/insistent status");
    assert.equal(requests.length, kind === "reused ID" ? 3 : 2);
    assert.match(notices.at(-1)!, /Proposed: 1 · resume observed: 1/);
    if (kind === "other chat") assert.doesNotMatch(notices.at(-1)!, /Strata:/);
    else assert.match(notices.at(-1)!, /Strata: 0 rejected calls · 0 unread markup/);
  });
}
