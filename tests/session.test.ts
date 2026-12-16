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
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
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

test("openai-completions: an explicit progress report continues once without endTurn or phases", async (t) => {
  const { session, branch, notices } = await setup(t, []);
  const local: Model<"openai-completions"> = {
    provider: "local-fixture",
    api: "openai-completions",
    baseUrl: "https://fixture.invalid/v1",
    id: "local",
    name: "Local",
    input: ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4000,
  };
  await session.setModel(local);
  const progress = "I will verify the alignment in the render.";
  const requests: {
    role: string;
    content: string | { type: "text"; text: string }[];
  }[][] = [];
  // Use Pi's real chat-completions serializer and SSE decoder. Only the first
  // response follows the protocol, using the marker from the wire, not Run.
  session.agent.streamFunction = (_, context, options) =>
    streamCompletions(local, context, {
      ...options,
      apiKey: "fixture",
      maxRetries: 0,
      fetch: async (_url, init) => {
        const { messages } = JSON.parse(init!.body as string);
        requests.push(messages);
        const tag = messages[0].content.match(
          /<!--pi-insistent:continue:[a-f0-9]+-->/,
        )?.[0];
        const content =
          [`${progress}\n${tag}`, "Verified.", progress][requests.length - 1] ??
          "Unexpected extra request";
        const chunk = {
          id: `chatcmpl_${requests.length}`,
          object: "chat.completion.chunk",
          model: local.id,
          choices: [
            { index: 0, delta: { role: "assistant", content }, finish_reason: "stop" },
          ],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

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
  assert.equal(session.getLastAssistantText(), progress);
  await session.prompt("/insistent status");
  assert.match(notices.at(-1)!, /Last prompt: adaptive · 0\/10 continuations · settled/);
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
