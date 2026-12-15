import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createAssistantMessageEventStream,
  getSystemMessageText,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import insistent from "../index.ts";
import { CONTINUATION } from "../src/run.ts";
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
  await session.bindExtensions({ onError: (error) => errors.push(error.error) });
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
  return { session, prompts, payloads, cwd, branch: () => sessionManager.getBranch() };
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
  const { session, cwd, payloads, branch, prompts } = await setup(t, [done(), done()]);
  const path = join(cwd, "models_cache.json");
  await writeFile(path, JSON.stringify(catalog));
  await session.prompt("/insistent codex");
  await session.prompt("First");
  assert.match(JSON.stringify(payloads[0]), /Synthetic model guidance/);
  assert.match(JSON.stringify(payloads[0]), /Synthetic budget guidance/);
  assert.doesNotMatch(JSON.stringify(branch()), /Synthetic/);
  await rm(path);
  await session.prompt("Second");
  assert.doesNotMatch(JSON.stringify(payloads[1]), /Synthetic/);
  assert.match(prompts[1]!, /Pi Insistent/);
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
  await session.prompt("/insistent codex");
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
