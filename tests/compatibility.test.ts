import assert from "node:assert/strict";
import { test } from "node:test";
import * as adaptive from "../src/adaptive.ts";
import { compatible, parsePolicy } from "../src/codex.ts";
import { CONTINUATION, Run } from "../src/run.ts";
import { progressSignal } from "../src/signals.ts";
import { answer, boundary, catalog, model } from "./fixtures.ts";

// Synthetic catalog only. Keep both routes pinned to the same timestamps and
// history, including a previous effort and a live mid-conversation update.
const target = {
  ...model,
  id: "gpt-6.3-astra",
  compat: { supportsMidConvoEffort: true },
};
const head = { role: "system", content: "Existing", timestamp: 0 } as const;
const user = { role: "user", content: "Task", timestamp: 1 } as const;
const entry = {
  role: "custom",
  customType: CONTINUATION,
  content: "Separator",
  display: false,
  timestamp: 2,
} as const;
const old = { type: "configuration_update", reasoning: { effort: "medium" } };
const live = {
  type: "configuration_update",
  reasoning: { effort: "max", summary: "auto" },
};

test("the signal helper preserves the optional response flag without changing Persistent", () => {
  const normal = answer("Update");
  assert.equal(progressSignal(normal, false, undefined, false), "endTurn");
  assert.equal(progressSignal(normal, true, undefined, false), undefined);
  const unfinished = { ...normal, endTurn: false };
  assert.equal(progressSignal(unfinished, false, undefined, true), undefined);
  assert.equal(progressSignal(unfinished, true, undefined, true), "endTurn");
});

test("the Adaptive module still exposes its separator and accepts three constructor arguments", () => {
  assert.equal(adaptive.CONTINUATION, CONTINUATION);
  assert.equal(adaptive.BOUNDARY, "[Automated turn boundary; no user input.]");
  const turn = new adaptive.AdaptiveTurn(undefined, 0, 1000);
  assert.equal(turn.profile, "portable");
  assert.equal(turn.started, 0);
  assert.equal(turn.deadline, 1000);
});

test("Astra guidance-only replays its own tool reminders and keeps the fixed-window warning", () => {
  const fixture = {
    ...catalog.models[0],
    slug: target.id,
    supported_reasoning_levels: [],
  };
  const policy = parsePolicy({ models: [fixture] }, target.id)!;
  const tool = {
    role: "toolResult" as const,
    toolName: "edit",
    toolCallId: "saved",
    content: [],
    isError: false,
    timestamp: 2,
  };
  const history = [head, user, tool];
  const before = structuredClone(history);
  for (const incremental of [true, false]) {
    const run = new Run({ mode: "on", limit: 3, minutes: 1 }, policy, 0);
    run.noteTool(tool.toolName, false);
    const first = run.project(history, incremental, 1_000);
    const original =
      "Files changed. Check the resulting behavior with a focused test or inspection before claiming success.";
    assert.ok(JSON.stringify(first).includes(original));
    assert.doesNotMatch(JSON.stringify(first), /<!--pi-insistent:|10% of the window/);
    if (incremental)
      assert.deepEqual(first.at(-1), { role: "system", content: original, timestamp: 2 });
    else assert.equal(first.length, history.length);
    const retry = run.project(history, incremental, 54_000);
    assert.match(JSON.stringify(retry[0]), /At most 10% of the window remains/);
    assert.equal(JSON.stringify(retry).includes(original), incremental);
    run.compacted = true;
    const compact = run.project([head, user], incremental, 55_000);
    assert.match(JSON.stringify(compact[0]), /After compaction, reconcile the summary/);
    assert.doesNotMatch(JSON.stringify(compact), /Files changed|<!--pi-insistent:/);
    assert.deepEqual(history, before);
    assert.equal(run.adaptive, undefined);
  }
});

test("Astra does not inject duplicate instructions found in a developer content array", () => {
  const fixture = { ...catalog.models[0], slug: target.id };
  const policy = parsePolicy({ models: [fixture] }, target.id)!;
  const run = new Run({ mode: "on", limit: 3 }, policy, 0);
  const existing = {
    role: "developer",
    content: [{ type: "input_text", text: policy.instructions }],
  };
  const body = {
    model: target.id,
    reasoning: { effort: "max" },
    input: [existing, user],
  };
  const original = structuredClone(body);
  assert.equal(
    run.codex!.project(body, target, policy, run.deadline, false, 1),
    undefined,
  );
  assert.deepEqual(body, original);
  assert.equal(run.codex!.requests, 0);
  const reply = answer("Stopped", {
    model: target.id,
    endTurn: false,
    content: [
      {
        type: "text",
        text: "Stopped",
        textSignature: '{"v":1,"id":"m","phase":"final_answer"}',
      },
    ],
  });
  run.noteAssistant(reply);
  assert.equal(run.continuation(boundary(reply), 2), undefined);
});

for (const persistent of [true, false]) {
  const name = persistent ? "Persistent" : "guidance only";
  for (const minutes of [undefined, 7]) {
    test(`Astra ${name}, ${minutes ? "fixed" : "rolling"} window keeps the v0.2.2 protocol`, () => {
      const fixture = {
        ...catalog.models[0],
        slug: target.id,
        supported_reasoning_levels: persistent ? [{ effort: "persistent" }] : [],
      };
      const policy = parsePolicy({ models: [fixture] }, target.id)!;
      const run = new Run({ mode: "on", limit: 3, minutes }, policy, 0);
      assert.equal(run.adaptive, undefined);
      const turn = run.codex!;
      const history = [head, user, entry];
      const input = [old, user, live];
      const body = { model: target.id, reasoning: { effort: "xhigh" }, input };
      const original = structuredClone({ history, body });
      const project = (now: number) => {
        const context = run.project(history, true, now);
        assert.equal(context.includes(entry), !persistent);
        assert.doesNotMatch(JSON.stringify(context), /<!--pi-insistent:/);
        return turn.project(body, target, policy, run.deadline, !!minutes, now)!;
      };
      const first = project(0);
      assert.deepEqual(first.input[0], old);
      assert.deepEqual(
        first.input.at(-1),
        persistent
          ? { ...live, reasoning: { ...live.reasoning, effort: "disabled" } }
          : live,
      );
      assert.deepEqual(first.reasoning, { effort: persistent ? "disabled" : "xhigh" });
      assert.deepEqual(project(999), first);
      input.push({ ...old, reasoning: { effort: "high" } });
      const next = project(300_000);
      assert.equal(run.deadline, minutes ? 420_000 : 900_000);
      assert.equal(JSON.stringify(next).includes("replaces"), persistent && !minutes);
      if (persistent)
        assert.deepEqual(next.input.slice(0, first.input.length), first.input);
      input.pop();
      run.compacted = true;
      const compact = project(305_000);
      assert.doesNotMatch(JSON.stringify(compact), /replaces|00:00:00 UTC/);
      assert.deepEqual({ history, body }, original);
      const reply = answer("Result", {
        model: target.id,
        endTurn: false,
        content: [
          {
            type: "text",
            text: "Result",
            textSignature: '{"v":1,"id":"m","phase":"final_answer"}',
          },
        ],
      });
      run.noteAssistant(reply);
      assert.equal(!!run.continuation(boundary(reply), 310_000)?.content, persistent);
      assert.equal(run.used, Number(persistent));
      assert.equal(
        turn.project(body, target, policy, run.deadline, !!minutes, run.deadline),
        undefined,
      );
      assert.equal(turn.requests, 4);
      const proxy = { ...target, baseUrl: "https://proxy.invalid/backend-api" };
      assert.equal(compatible(proxy), false);
      assert.equal(
        turn.project(body, proxy, policy, run.deadline, !!minutes, 1),
        undefined,
      );
      assert.equal(turn.requests, 4);
    });
  }
}
