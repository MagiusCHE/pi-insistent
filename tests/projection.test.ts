import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTINUATION, Run } from "../src/run.ts";
import { answer, boundary } from "./fixtures.ts";

const on = { mode: "on", limit: 3, minutes: 2 } as const;
const head = { role: "system", content: "Keep this", timestamp: 0 } as const;
const prompt = { role: "user", content: "Check", timestamp: 1 } as const;
const read = (timestamp: number) => ({
  role: "toolResult" as const,
  toolName: "read",
  toolCallId: `r${timestamp}`,
  content: [{ type: "text" as const, text: "Result" }],
  isError: false,
  timestamp,
});
const reminder = (content: string, timestamp: number) => ({
  role: "custom" as const,
  customType: CONTINUATION,
  display: false,
  content,
  timestamp,
});

for (const incremental of [false, true]) {
  const kind = incremental ? "incremental" : "flat";
  test(`${kind}: UTC deadline, clock cadence and final warning use only existing requests`, () => {
    const run = new Run(on, undefined, 0);
    const first = run.project([head, prompt], incremental, 0);
    assert.match(
      JSON.stringify(first[0]),
      /120 seconds.*1970-01-01 00:00:00 UTC.*Task deadline: 1970-01-01 00:02:00 UTC/,
    );
    const before = [head, prompt, read(59_000)];
    const start = run.project(before, incremental, 59_999);
    assert.equal(start.length, before.length);
    const next = [...before, read(60_000)];
    const middle = run.project(next, incremental, 60_000);
    assert.deepEqual(middle.slice(0, start.length), start);
    if (incremental)
      assert.match(JSON.stringify(middle.at(-1)), /Time: 1970-01-01 00:01:00 UTC/);
    else assert.equal(middle.length, next.length);
    assert.doesNotMatch(JSON.stringify(middle), /10%/);
    const close = [...next, read(108_000)];
    const warning = run.project(close, incremental, 108_000);
    assert.deepEqual(warning.slice(0, middle.length), middle);
    assert.equal(warning.at(-1)?.role, incremental ? "system" : "custom");
    assert.match(JSON.stringify(warning.at(-1)), /00:01:48 UTC.*10%/);
    assert.deepEqual(run.project(close, incremental, 109_000), warning);
    const last = run.project([...close, read(115_000)], incremental, 115_000);
    assert.deepEqual(last.slice(0, warning.length), warning);
    assert.equal(JSON.stringify(last).match(/10%/g)?.length, 1);
    const expired = run.project(close, incremental, run.deadline);
    assert.match(JSON.stringify(expired), /window has ended/);
    assert.doesNotMatch(JSON.stringify(expired), /pi-insistent:continue|Time: |10%/);
    assert.equal(run.adaptive!.stats.guidance, 6);
    assert.equal(run.adaptive!.stats.requests, 7);
    assert.equal(run.deadline, 120_000);
    assert.equal(run.used, 0);
  });

  test(`${kind}: remaining counts are frozen at each adaptive boundary, even in the same millisecond`, () => {
    const run = new Run(on, undefined, 0);
    const first = answer("Check", { endTurn: false });
    const second = answer("Recheck", { endTurn: false });
    function schedule(reply: typeof first) {
      run.noteAssistant(reply);
      const entry = run.continuation(boundary(reply), 100)!;
      assert.ok(entry.content);
      assert.doesNotMatch(entry.content, /remaining|Time:/);
      return reminder(entry.content, 100);
    }
    const one = [head, prompt, first, schedule(first)];
    const original = run.project(one, incremental, 100);
    assert.match(
      JSON.stringify(original.at(-1)),
      /Automatic continuations remaining: 2\./,
    );
    assert.doesNotMatch(JSON.stringify(original[0]), /continuations remaining/);
    const two = [...one, second, schedule(second)];
    const projected = run.project(two, incremental, 100);
    assert.deepEqual(projected.slice(0, original.length), original);
    assert.match(
      JSON.stringify(projected.at(-1)),
      /Automatic continuations remaining: 1\./,
    );
    assert.deepEqual(run.project(two, incremental, 3_000), projected);
    assert.doesNotMatch(JSON.stringify(two), /continuations remaining/);
    run.compacted = true;
    const compacted = run.project(
      [head, prompt, second, two.at(-1)!],
      incremental,
      4_000,
    );
    const note = JSON.stringify(compacted.at(-1));
    assert.match(note, /After compaction/);
    assert.match(note, /Automatic continuations remaining: 1\./);
    assert.doesNotMatch(
      JSON.stringify(run.project(two, incremental, run.deadline)),
      /continuations remaining/,
    );
  });

  test(`${kind}: projecting a checkpoint twice cannot move the following continuation's clock or count`, () => {
    const run = new Run(on, undefined, 0);
    const batch = [head, prompt, { ...read(10), toolName: "write" }];
    run.noteTool("write", false);
    run.project(batch, incremental, 1_000);
    const reply = answer("Checking", { endTurn: false });
    run.noteAssistant(reply);
    const entry = run.continuation(boundary(reply), 1_500)!;
    assert.ok(entry.content);
    const history = [...batch, reply, reminder(entry.content, 2_000)];
    const first = run.project(history, incremental, 2_000);
    assert.match(JSON.stringify(first.at(-1)), /00:00:02 UTC.*remaining: 2\./);
    assert.deepEqual(run.project(first, incremental, 5_000), first);
    const tail = { ...reminder("Other note", 3_000), customType: "other" };
    assert.deepEqual(run.project([...history, tail], incremental, 6_000), [
      ...first,
      tail,
    ]);
  });

  test(`${kind}: checkpoints stay after the batch, retries replay them and compaction drops them`, () => {
    const run = new Run(on, undefined, 0);
    const first = run.project([head, prompt], incremental, 0);
    const write = { ...read(1), toolName: "write" };
    const failed = { ...read(2), isError: true };
    const batch = [head, prompt, write, failed];
    const original = structuredClone(batch);
    run.noteTool(write.toolName, false);
    run.noteTool(failed.toolName, true);
    const check = run.project(batch, incremental, 5_000);
    assert.deepEqual(check.slice(0, 2), first);
    assert.deepEqual(check.slice(2, 4), [write, failed]);
    assert.equal(check.length, 5);
    assert.match(JSON.stringify(check.at(-1)), /00:00:05 UTC.*failure.*Files changed/);
    assert.deepEqual(run.project(batch, incremental, 10_000), check);
    assert.deepEqual(run.project(check, incremental, 10_000), check);
    assert.equal(run.adaptive!.stats.checkpoints, 1);
    // Crossing the warning threshold on a retry must not rewrite a cached note
    // or suppress the warning on the next new boundary.
    assert.deepEqual(run.project(batch, incremental, 110_000), check);
    const next = run.project([...batch, read(3)], incremental, 111_000);
    assert.deepEqual(next.slice(0, check.length), check);
    assert.match(JSON.stringify(next.at(-1)), /10%/);
    run.compacted = true;
    const after = run.project(batch, incremental, 112_000);
    assert.doesNotMatch(JSON.stringify(after), /Files changed|failure|00:00:05 UTC/);
    assert.match(JSON.stringify(after.at(-1)), /After compaction.*10%/);
    assert.equal(run.adaptive!.stats.checkpoints, 2);
    assert.deepEqual(batch, original);
    assert.equal(run.deadline, 120_000);
  });
}

test("only current scheduler entries receive instructions, never history, unrelated messages or expired tasks", () => {
  const run = new Run(on, undefined, 100);
  const old = reminder("Old deadline and automatic continuations remaining", 20);
  const unrelated = { ...old, customType: "other", content: "Keep this message" };
  const active = answer("Checking", { endTurn: false });
  run.noteAssistant(active);
  const scheduler = run.continuation(boundary(active), 200)!;
  assert.ok(scheduler.content);
  assert.doesNotMatch(scheduler.content, /follow|continue|deadline|Time:/i);
  const current = reminder(scheduler.content, 205);
  const history = [
    head,
    answer("First"),
    old,
    answer("Second"),
    old,
    unrelated,
    prompt,
    active,
    current,
  ];
  const original = structuredClone(history);
  const request = run.project(history, false, 1_000);
  assert.doesNotMatch(JSON.stringify(request), /Old deadline/);
  assert.match(JSON.stringify(request[2]), /no user input/);
  assert.deepEqual(request[4], unrelated);
  assert.match(JSON.stringify(request.at(-1)), /not user approval.*00:00:01 UTC/);
  assert.deepEqual(
    run
      .project([...history, answer("More"), read(5)], false, 8_000)
      .slice(0, request.length),
    request,
  );
  const expired = run.project(history, false, run.deadline);
  assert.doesNotMatch(
    JSON.stringify(expired),
    /automated continuation|Time:|Old deadline/,
  );
  assert.match(JSON.stringify(expired.at(-1)), /no user input/);
  assert.deepEqual(history, original);
  assert.equal(run.used, 1);
});
