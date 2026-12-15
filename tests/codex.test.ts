import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexTurn, compatible, parsePolicy } from "../src/codex.ts";
import { catalog, model } from "./fixtures.ts";

const policy = parsePolicy(catalog, model.id)!;
const payload = {
  model: model.id,
  stream: true,
  reasoning: { effort: "max" },
  input: [
    { role: "developer", content: "Existing" },
    { role: "user", content: "Task" },
  ],
};

test("only an exact, unambiguous model with non-empty persistence instructions qualifies", () => {
  for (const invalid of [
    null,
    {},
    { models: [null] },
    { models: [...catalog.models, ...catalog.models] },
    { models: [{ slug: model.id, model_messages: { persistent_instructions: "  " } }] },
  ]) {
    assert.equal(parsePolicy(invalid, model.id), undefined);
  }
  assert.equal(parsePolicy(catalog, model.id + "-preview"), undefined);
  assert.equal(policy.instructions, "Synthetic model guidance");
  assert.equal(policy.budget?.refresh, 300);
  assert.equal(policy.persistentEffort, true);
  const messages = {
    persistent_instructions: "Valid",
    persistent_turn_budget: { budget_seconds: -1, instructions: "Invalid" },
  };
  assert.deepEqual(
    parsePolicy({ models: [{ slug: model.id, model_messages: messages }] }, model.id),
    { model: model.id, instructions: "Valid" },
  );
});

test("do not send local instructions to another model, proxy or provider", () => {
  assert.ok(compatible(model));
  const turn = new CodexTurn();
  for (const target of [
    undefined,
    { ...model, id: "other" },
    { ...model, provider: "other" },
    { ...model, api: "openai-responses" },
    { ...model, baseUrl: "https://chatgpt.com.example/backend-api" },
    { ...model, baseUrl: "http://chatgpt.com/backend-api" },
    { ...model, baseUrl: "https://example.org" },
  ]) {
    assert.equal(turn.project(payload, target, policy, 500, false, 1), undefined);
  }
  for (const wrong of [
    null,
    {},
    { ...payload, input: "not a list" },
    { ...payload, input: [{ role: "assistant" }] },
    { ...payload, reasoning: "invalid" },
    { ...payload, model: "other" },
  ]) {
    assert.equal(turn.project(wrong, model, policy, 500, false, 1), undefined);
  }
  assert.equal(turn.project(payload, model, policy, 500, false, 500), undefined);
  assert.equal(turn.requests, 0);
});

test("the request uses the Codex tags, deadline and Persistent effort without changing the source", () => {
  const turn = new CodexTurn();
  const original = structuredClone(payload);
  const result = turn.project(payload, model, policy, 600_000, false, 0)!;
  assert.deepEqual(payload, original);
  assert.deepEqual(result, {
    ...original,
    reasoning: { effort: "disabled" },
    input: [
      original.input[0],
      {
        role: "developer",
        content: "<persistent_mode>\nSynthetic model guidance\n</persistent_mode>",
      },
      {
        role: "developer",
        content:
          "<developer_instructions>Synthetic budget guidance</developer_instructions>\n\nDue 1970-01-01 00:10:00 UTC.",
      },
      original.input[1],
      {
        role: "developer",
        content:
          "<current_time_reminder>It is 1970-01-01 00:00:00 UTC.</current_time_reminder>",
      },
    ],
  });
  assert.equal(turn.project(result, model, policy, 600_000, false, 2), undefined);
  assert.equal(
    turn.project(
      { ...payload, instructions: policy.instructions },
      model,
      policy,
      600_000,
      false,
      3,
    ),
    undefined,
  );
  const capped = new CodexTurn().project(payload, model, policy, 600_000, true, 0)!;
  assert.doesNotMatch(JSON.stringify(capped), /Synthetic budget guidance|Due /);
  assert.match(JSON.stringify(capped), /task deadline is 1970-01-01 00:10:00 UTC/);
});

test("a guidance-only catalog never changes Pi effort, even with a budget", () => {
  for (const levels of [undefined, [], [null, { effort: "max" }], ["persistent"]]) {
    const basic = parsePolicy(
      { models: [{ ...catalog.models[0], supported_reasoning_levels: levels }] },
      model.id,
    )!;
    const result = new CodexTurn().project(payload, model, basic, 600_000, false, 0)!;
    assert.match(JSON.stringify(result), /Synthetic model guidance/);
    assert.doesNotMatch(JSON.stringify(result), /current_time_reminder|disabled/);
    assert.deepEqual(result.reasoning, payload.reasoning);
  }
});

test("a previous session effort cannot override the live update; replay does not edit history", () => {
  const old = { type: "configuration_update", reasoning: { effort: "high" } };
  const update = {
    type: "configuration_update",
    reasoning: { effort: "max", summary: "auto" },
    extra: 7,
  };
  const items = [
    payload.input[0],
    old,
    { role: "user", content: "Old" },
    { role: "assistant", content: "Old result" },
    payload.input[1],
    update,
  ];
  const original = {
    ...payload,
    reasoning: { effort: "xhigh", summary: "auto" },
    input: items,
  };
  const target = { ...model, compat: { supportsMidConvoEffort: true } };
  const turn = new CodexTurn();
  const first = turn.project(original, target, policy, 600_000, false, 0)!;
  assert.deepEqual(first.reasoning, { effort: "disabled", summary: "auto" });
  assert.deepEqual(first.input.slice(0, 4), items.slice(0, 4));
  assert.deepEqual(first.input.at(-1), {
    ...update,
    reasoning: { effort: "disabled", summary: "auto" },
  });
  assert.equal(update.reasoning.effort, "max");
  assert.equal(original.reasoning.effort, "xhigh");
  const reply = [
    { type: "function_call", call_id: "c" },
    { type: "function_call_output", call_id: "c", output: "ok" },
  ];
  const next = turn.project(
    { ...original, input: [...items, ...reply] },
    target,
    policy,
    900_000,
    false,
    300_000,
  )!;
  assert.deepEqual(next.input.slice(0, first.input.length + 2), [
    ...first.input,
    ...reply,
  ]);
  assert.match(
    JSON.stringify(next.input.slice(-2)),
    /00:15:00 UTC.*replaces.*00:05:00 UTC/,
  );
  turn.resetWindow();
  const compact = turn.project(payload, target, policy, 900_000, false, 305_000)!;
  assert.doesNotMatch(JSON.stringify(compact), /00:10:00 UTC|replaces|00:00:00 UTC/);
  assert.deepEqual(compact.input.at(-1), {
    type: "configuration_update",
    reasoning: { effort: "disabled" },
  });
});
