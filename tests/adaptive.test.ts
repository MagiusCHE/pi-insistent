import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { parsePolicy } from "../src/codex.ts";
import { Run } from "../src/run.ts";
import { answer, boundary, catalog, model } from "./fixtures.ts";

const on = { mode: "on", limit: 3 } as const;
const head = { role: "system", content: "Original", timestamp: 0 } as const;

function guidance(run: Run, now = 0) {
  const first = run.project([head], false, now)[0];
  assert.equal(first?.role, "system");
  return first.sections?.pi_insistent ?? "";
}

function marker(run: Run) {
  const tag = guidance(run).match(/^<!--pi-insistent:continue:[a-f0-9]+-->$/m)?.[0];
  assert.ok(tag);
  return tag;
}

function finish(run: Run, reply: AssistantMessage) {
  return boundary(run.noteAssistant(reply)?.message ?? reply);
}

test("only adaptive runs with continuations available issue a task-specific marker", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  run.noteTool("write", false);
  assert.equal(marker(run), tag);
  const other = new Run(on, undefined, 0, true);
  assert.notEqual(marker(other), tag);
  const stale = answer(`Check output\n${tag}`);
  assert.equal(other.continuation(finish(other, stale), 1), undefined);
  assert.doesNotMatch(guidance(run, run.deadline), /pi-insistent:continue/);
  assert.doesNotMatch(
    guidance(new Run({ ...on, limit: 0 }, undefined, 0)),
    /pi-insistent:continue/,
  );

  const persistent = parsePolicy(catalog, model.id)!;
  for (const policy of [persistent, { ...persistent, persistentEffort: undefined }]) {
    const codex = new Run(on, policy, 0);
    assert.doesNotMatch(guidance(codex), /pi-insistent:continue|For multi-step tasks/);
    assert.equal(codex.noteAssistant(stale), undefined);
    assert.equal(codex.continuation(boundary(stale), 1), undefined);
  }
});

test("prose, bare markers, examples, mixed blocks and non-stop replies are inert", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const text = `Check output\n${tag}`;
  const block = { type: "text" as const, text };
  for (const reply of [
    answer("I still need to run the checks."),
    answer(tag),
    answer(`Check output ${tag}`),
    answer(`> Check output\n${tag}`),
    answer(`\`\`\`\n${tag}\n\`\`\``),
    answer(`Here is an example:\n${text}`),
    answer(`${text}\nAll done.`),
    answer(`${tag}\n${tag}`),
    answer(text, { stopReason: "length" }),
    answer(text, { stopReason: "aborted" }),
    answer(text, { stopReason: "error" }),
    answer("", { content: [{ type: "thinking", thinking: text }] }),
    answer("", { content: [block, { type: "text", text: "More" }] }),
    answer("", { content: [{ type: "text", text: "Before" }, block] }),
    answer("", {
      content: [block, { type: "toolCall", name: "read", id: "1", arguments: {} }],
    }),
  ]) {
    assert.equal(run.noteAssistant(reply), undefined);
    assert.equal(run.continuation(boundary(reply), 1), undefined);
  }
  assert.equal(run.used, 0);
});

test("an adaptive delegation keeps provider blocks and stops repeated marked updates", () => {
  const run = new Run(on, undefined, 0, true);
  const tag = marker(run);
  const thinking = { type: "thinking" as const, thinking: "", redacted: true };
  const update = answer("", {
    content: [thinking, { type: "text", text: `Check output\n${tag}` }],
  });
  const cleaned = run.noteAssistant(update)!.message;
  assert.deepEqual(cleaned.content, [thinking, { type: "text", text: "Check output" }]);
  assert.ok(run.continuation(boundary(cleaned), 1)?.content);
  assert.match(run.continuation(finish(run, update), 2)!.stopped!, /repeated/);
  assert.equal(run.used, 1);
});

test("a marker cannot override a final signal, a replacement, a queue or another continuation", () => {
  const run = new Run(on, undefined, 0);
  const text = `Check output\n${marker(run)}`;
  const signed = (phase: string) => ({
    type: "text" as const,
    text,
    textSignature: JSON.stringify({ v: 1, id: "m", phase }),
  });
  for (const reply of [
    answer(text, { endTurn: true }),
    answer("", { content: [signed("final_answer")] }),
    answer("", { content: [signed("unknown")] }),
  ]) {
    assert.equal(run.continuation(finish(run, reply), 1), undefined);
  }
  const event = finish(run, answer(text));
  const replaced = answer("", {
    content: [{ ...signed("unknown"), text: "Check output" }],
  });
  assert.equal(run.continuation(boundary(replaced), 1), undefined);
  assert.equal(run.continuation(boundary(answer("Replaced")), 1), undefined);
  assert.equal(run.continuation({ ...event, continue: true }, 1), undefined);
  event.context.pendingMessages.push({ role: "user", content: "Wait", timestamp: 124 });
  assert.equal(run.continuation(event, 1), undefined);
  // Even an identical timestamp and text cannot carry a signal into another reply.
  assert.equal(run.continuation(finish(run, answer("Check output")), 1), undefined);
  assert.equal(run.used, 0);
});

test("portable requests share the native progress fingerprint, budget and limit", () => {
  const run = new Run({ ...on, limit: 2 }, undefined, 0);
  const tag = marker(run);
  const marked = answer(`Check output\r\n${tag}\n`);
  assert.ok(run.continuation(finish(run, marked), 1)?.content);
  const repeated = answer("Check output", { endTurn: false });
  assert.match(run.continuation(finish(run, repeated), 2)!.stopped!, /repeated/);
  run.noteTool("read", false);
  assert.ok(run.continuation(finish(run, marked), 3)?.content);
  assert.doesNotMatch(guidance(run, 4), /pi-insistent:continue/);
  assert.match(run.continuation(finish(run, marked), 4)!.stopped!, /limit/);
  assert.equal(run.used, 2);

  const short = new Run({ ...on, minutes: 1 }, undefined, 0);
  const late = finish(short, answer(`Check output\n${marker(short)}`));
  assert.match(short.continuation(late, 60_000)!.stopped!, /time budget/);
  assert.equal(short.used, 0);
});
