import assert from "node:assert/strict";
import { test } from "node:test";
import { addPolicy, compatible, parsePolicy } from "../src/codex.ts";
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
  for (const target of [
    undefined,
    { ...model, id: "other" },
    { ...model, provider: "other" },
    { ...model, api: "openai-responses" },
    { ...model, baseUrl: "https://chatgpt.com.example/backend-api" },
    { ...model, baseUrl: "http://chatgpt.com/backend-api" },
    { ...model, baseUrl: "https://example.org" },
  ]) {
    assert.equal(addPolicy(payload, target, policy, 0, false), undefined);
  }
  for (const wrong of [
    null,
    {},
    { ...payload, input: "not a list" },
    { ...payload, model: "other" },
  ]) {
    assert.equal(addPolicy(wrong, model, policy, 0, false), undefined);
  }
});

test("catalog augmentation preserves the original body, effort and order; it is idempotent", () => {
  const original = structuredClone(payload);
  const result = addPolicy(payload, model, policy, 600_000, false)!;
  assert.deepEqual(payload, original);
  assert.deepEqual(result.input[0], original.input[0]);
  assert.deepEqual(result.input.at(-1), original.input.at(-1));
  assert.deepEqual(result.input[1], { role: "developer", content: policy.instructions });
  assert.deepEqual(result.input[3], {
    role: "developer",
    content: "Due 1970-01-01T00:10:00.000Z.",
  });
  assert.deepEqual({ ...result, input: original.input }, original);
  assert.equal(addPolicy(result, model, policy, 600_000, false), undefined);
  assert.equal(
    addPolicy({ ...payload, instructions: policy.instructions }, model, policy, 0, false),
    undefined,
  );
  const capped = addPolicy(payload, model, policy, 600_000, true)!;
  assert.doesNotMatch(JSON.stringify(capped), /Synthetic budget guidance|Due /);
});
