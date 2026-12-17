import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { parsePolicy } from "../src/codex.ts";
import { PORTABLE_SECONDS, Run, unfinished } from "../src/run.ts";
import { DEFAULTS } from "../src/settings.ts";
import { answer, boundary, catalog, model } from "./fixtures.ts";

function begin() {
  const run = new Run({ ...DEFAULTS, mode: "on" }, undefined, 0);
  run.noteAssistant(answer("Checking", { endTurn: false }));
  return run;
}

function update(run: Run, text: string, now: number) {
  const reply = answer(text, { endTurn: false });
  run.noteAssistant(reply);
  return run.continuation(boundary(reply), now);
}

function signed(phase: string) {
  return {
    type: "text" as const,
    text: "Update",
    textSignature: JSON.stringify({ v: 1, id: "msg_1", phase }),
  };
}

test("continuation uses structured evidence, never phrases in normal text", () => {
  assert.ok(unfinished(answer("Working", { endTurn: false })));
  const commentary = signed("commentary");
  const final = signed("final_answer");
  assert.ok(unfinished(answer("", { content: [commentary] })));
  for (const fields of [
    {},
    { endTurn: true, content: [commentary] },
    { endTurn: false, content: [commentary, final] },
    { content: [commentary, { type: "text", text: "Finished" }] },
    { content: [{ ...commentary, textSignature: "{unreadable" }] },
    { content: [{ ...commentary, textSignature: "opaque" }] },
    {
      endTurn: false,
      content: [{ type: "toolCall", id: "id", name: "read", arguments: {} }],
    },
  ] satisfies Partial<AssistantMessage>[]) {
    assert.equal(
      unfinished(answer('I will keep working. "end_turn": false', fields)),
      false,
    );
  }
  for (const stopReason of [
    "aborted",
    "error",
    "toolUse",
    "pending",
    "deferred",
    "length",
  ] as const) {
    assert.equal(unfinished(answer("", { stopReason, endTurn: false })), false);
  }
});

test("Persistent follows the response flag, not the phase of a single message", () => {
  const final = [signed("final_answer")];
  assert.ok(unfinished(answer("", { content: final, endTurn: false }), true));
  assert.equal(unfinished(answer("", { content: final }), true), false);
  assert.equal(unfinished(answer("", { content: [signed("commentary")] }), true), false);
  assert.equal(
    unfinished(answer("", { stopReason: "length", endTurn: false }), true),
    false,
  );
});

test("never reopen failed, cancelled, queued or superseded work", () => {
  for (const outcome of ["aborted", "error"] as const) {
    const run = begin();
    assert.equal(run.continuation({ ...boundary(), outcome }, 1), undefined);
    assert.equal(run.continuation(boundary(), 1), undefined);
    assert.equal(run.used, 0);
  }
  assert.equal(begin().continuation({ ...boundary(), continue: true }, 1), undefined);
  const event = boundary();
  const steering = { role: "user" as const, content: "Stop", timestamp: 124 };
  event.context.pendingMessages.push(steering);
  assert.equal(begin().continuation(event, 1), undefined);
  event.context.pendingMessages = [];
  event.context.contextMessages.push(steering);
  assert.equal(begin().continuation(event, 1), undefined);
  const run = begin();
  run.noteAssistant(answer("Checking", { timestamp: 999, endTurn: false }));
  assert.equal(run.continuation(boundary(), 1), undefined);
  assert.equal(run.used, 0);
});

test("the guard catches cycles without counting tool turns against the limit", () => {
  const run = begin();
  const event = boundary();
  assert.ok(run.continuation(event, 1)?.content);
  assert.ok(update(run, "Different", 2)?.content);
  run.noteTool("bash", true);
  assert.match(update(run, "Checking", 3)!.stopped!, /repeated/);
  run.noteTool("read", false);
  assert.ok(update(run, "Checking", 4)?.content);
  assert.equal(run.used, 3);
});

test("the default allows ten automatic continuations and stops the eleventh", () => {
  const run = begin();
  for (let i = 0; i < 10; i++) {
    assert.ok(update(run, `Update ${i}`, i)?.content);
  }
  assert.match(update(run, "Checking", 10)!.stopped!, /limit/);
  assert.equal(run.used, 10);
});

test("adaptive guidance reacts to changes, errors, long tool sequences and compaction once", () => {
  const run = begin();
  const instructions = (now: number) =>
    JSON.stringify(
      run.project([{ role: "system", content: "Keep me", timestamp: 0 }], false, now),
    );
  const plain = instructions(0);
  run.noteTool("edit", false);
  run.noteTool("bash", true);
  for (let i = 0; i < 6; i++) run.noteTool("read", false);
  run.compacted = true;
  const checkpoint = instructions(1);
  for (const text of [
    "Files changed",
    "failure",
    "Progress checkpoint",
    "After compaction",
  ]) {
    assert.ok(checkpoint.includes(text));
  }
  assert.equal(instructions(2), plain);
  assert.equal(run.used, 0);
  assert.equal(run.deadline, PORTABLE_SECONDS * 1000);
  assert.match(instructions(run.deadline), /window has ended/);
  assert.match(update(run, "Checking", run.deadline)!.stopped!, /time budget/);
});

test("incremental models keep a stable request prefix across file checks; compaction drops stale notes", () => {
  const run = begin();
  const head = {
    role: "system" as const,
    content: "Original prompt",
    sections: { existing: "Existing" },
    timestamp: 1,
  };
  const write = {
    role: "toolResult" as const,
    toolName: "write",
    toolCallId: "call",
    content: [],
    isError: false,
    timestamp: 2,
  };
  const base = run.project([head], true, 0);
  run.noteTool(write.toolName, false);
  const check = run.project([head, write], true, 1);
  assert.deepEqual(check[0], base[0]);
  assert.deepEqual(head.sections, { existing: "Existing" });
  assert.equal(check[2]?.role, "system");
  assert.match(JSON.stringify(check[2]), /Files changed/);
  const again = run.project([head, write, answer("Next")], true, 2);
  assert.deepEqual(again.slice(0, 3), check);
  run.compacted = true;
  const compact = run.project([head, write], true, 3);
  assert.match(JSON.stringify(compact), /After compaction/);
  assert.doesNotMatch(JSON.stringify(compact), /Files changed/);
});

test("a rolling catalog deadline can refresh only on active requests, never after expiry or under an explicit cap", () => {
  const policy = parsePolicy(catalog, model.id)!;
  const settings = { ...DEFAULTS, mode: "on" as const };
  const rolling = new Run(settings, policy, 0);
  rolling.lastAssistant = 123;
  assert.ok(rolling.continuation(boundary(), 10)?.content);
  rolling.refresh(299_999);
  assert.equal(rolling.deadline, 600_000);
  rolling.refresh(300_000);
  assert.equal(rolling.deadline, 900_000);
  assert.equal(rolling.used, 1);
  rolling.refresh(900_000);
  assert.equal(rolling.deadline, 900_000);
  const capped = new Run({ ...settings, minutes: 7 }, policy, 0);
  capped.refresh(305_000);
  assert.equal(capped.deadline, 420_000);
});
