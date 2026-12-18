import assert from "node:assert/strict";
import { test } from "node:test";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { CONTINUATION, Run } from "../src/run.ts";
import { answer, boundary } from "./fixtures.ts";

const on = { mode: "on", limit: 3, minutes: 2 } as const;
const head = { role: "system", content: "Keep this", timestamp: 0 } as const;
const prompt = { role: "user", content: "Check", timestamp: 1 } as const;
const summary = {
  role: "compactionSummary" as const,
  timestamp: 500,
  tokensBefore: 34000,
  summary: "Original state\ufffd",
};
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

function nextCycle(
  run: Run,
  content: string,
  timestamp: number,
  parentId: string | null = null,
) {
  run.adaptive!.resumes.startCycle({
    type: "custom_message",
    id: "next",
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    customType: CONTINUATION,
    content,
    display: false,
  });
  return reminder(content, timestamp);
}

test("neutral entries without an observed proposal never inject active instructions", () => {
  const run = new Run(on, undefined, 0);
  const unrelated = reminder("[Automated turn boundary; no user input.]", 100);
  const history = [head, prompt, answer("Earlier"), unrelated, answer("Latest")];
  const result = run.project(history, false, 1_000);
  assert.deepEqual(result[3], unrelated);
  assert.doesNotMatch(JSON.stringify(result), /automated continuation|remaining: 3/);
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
      return nextCycle(run, entry.content, 100);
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
    assert.equal(run.adaptive!.resumes.observed, 2);
    assert.equal(run.adaptive!.resumes.replies, 1);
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
    assert.equal(run.adaptive!.resumes.observed, 2);
    assert.equal(run.used, 2);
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
    const history = [...batch, reply, nextCycle(run, entry.content, 2_000)];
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
    assert.deepEqual(run.project(check, incremental, 110_000), check);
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

  test(`${kind}: compaction and expiry retire checkpoints even on an already projected context`, () => {
    for (const compact of [false, true]) {
      const run = new Run(on, undefined, 0);
      run.noteTool("edit", false);
      const first = run.project([head, prompt, read(1)], incremental, 1_000);
      run.noteTool("write", true);
      const second = run.project([...first, read(2)], incremental, 2_000);
      const original = structuredClone(second);
      assert.match(JSON.stringify(second), /Files changed.*failure/);
      run.compacted = compact;
      const time = compact ? 3_000 : run.deadline;
      const reset = run.project(second, incremental, time);
      assert.doesNotMatch(JSON.stringify(reset), /Files changed|failure|00:00:0[12] UTC/);
      assert.equal(reset.length, compact ? 5 : 4);
      if (compact)
        assert.match(JSON.stringify(reset.at(-1)), /00:00:03 UTC.*After compaction/);
      else assert.match(JSON.stringify(reset[0]), /window has ended/);
      assert.deepEqual(run.project(reset, incremental, time + 1), reset);
      run.noteAssistant(answer("Transient", { stopReason: "error" }));
      assert.deepEqual(
        run.project(structuredClone(second), incremental, time + 2),
        reset,
      );
      assert.deepEqual(second, original);
    }
  });

  test(`${kind}: expiry on retry retires both versions of a compacted checkpoint`, () => {
    const run = new Run(on, undefined, 0);
    run.noteTool("edit", false);
    const original = run.project([head, prompt, read(1)], incremental, 1_000);
    run.compacted = true;
    const compacted = run.project(original, incremental, 2_000);
    assert.match(JSON.stringify(original), /Files changed/);
    assert.match(JSON.stringify(compacted), /After compaction/);
    run.noteAssistant(answer("Transient", { stopReason: "error" }));
    for (const before of [original, compacted]) {
      const expired = run.project(structuredClone(before), incremental, run.deadline);
      assert.match(JSON.stringify(expired[0]), /window has ended/);
      assert.doesNotMatch(JSON.stringify(expired), /After compaction|Files changed/);
      assert.equal(expired.length, 3);
    }
  });

  test(`${kind}: reset preserves other extensions' notes after the same tool result`, () => {
    const run = new Run(on, undefined, 0);
    run.noteTool("edit", false);
    const first = run.project([head, prompt, read(1)], incremental, 1_000);
    const own = first.at(-1)!;
    assert.ok(own.role === "custom" || own.role === "system");
    const other = { ...own, content: "Another extension" };
    const result = run.project([...first.slice(0, -1), other], incremental, run.deadline);
    assert.deepEqual(result.at(-1), other);
  });

  test(`${kind}: intervening system updates preserve one checkpoint until reset`, () => {
    for (const compact of [false, true]) {
      const run = new Run(on, undefined, 0);
      run.noteTool("edit", false);
      const first = run.project([head, prompt, read(1)], incremental, 1_000);
      const updates = [
        { role: "system" as const, timestamp: 2, content: "Other extension" },
        {
          role: "system" as const,
          timestamp: 3,
          content: "",
          toolsRemoved: [{ name: "edit" }],
        },
      ];
      const moved = [...first.slice(0, -1), ...updates, first.at(-1)!];
      const original = structuredClone(moved);
      run.noteAssistant(answer("Transient", { stopReason: "error" }));
      assert.deepEqual(run.project(moved, incremental, 110_000), original);
      run.compacted = compact;
      const now = compact ? 111_000 : run.deadline;
      const after = run.project(moved, incremental, now);
      assert.doesNotMatch(JSON.stringify(after), /Files changed/);
      assert.deepEqual(after.slice(-2), updates);
      assert.deepEqual(run.project(after, incremental, now + 1), after);
      assert.deepEqual(moved, original);
    }
  });

  test(`${kind}: a different tool result breaks checkpoint attribution`, () => {
    const run = new Run(on, undefined, 0);
    run.noteTool("edit", false);
    const first = run.project([head, prompt, read(1)], incremental, 1_000);
    const other = { ...read(1), toolCallId: "other" };
    const moved = [...first.slice(0, -1), other, first.at(-1)!];
    assert.deepEqual(
      run.project(moved, incremental, run.deadline).slice(1),
      moved.slice(1),
    );
  });
}

for (const reset of ["compaction", "expiry"] as const) {
  test(`${reset} preserves tool changes attached to an incremental checkpoint`, () => {
    const run = new Run(on, undefined, 0);
    run.noteTool("edit", false);
    const originalTool = { name: "write", description: "Write", parameters: {} };
    const first = run.project(
      [{ ...head, toolsAdded: [originalTool] }, prompt, read(10)],
      true,
      1_000,
    );
    const note = first.at(-1)!;
    assert.equal(note.role, "system");
    const toolsAdded = [{ name: "inspect", description: "Inspect", parameters: {} }];
    const toolsRemoved = [{ name: "write" }];
    const modified = [...first.slice(0, -1), { ...note, toolsAdded, toolsRemoved }];
    const original = structuredClone(modified);
    run.compacted = reset === "compaction";
    const now = run.compacted ? 2_000 : run.deadline;
    const result = run.project(modified, true, now);
    assert.deepEqual(getCurrentTools(first), [originalTool]);
    assert.deepEqual(getCurrentTools(modified), toolsAdded);
    assert.deepEqual(getCurrentTools(result), toolsAdded);
    assert.doesNotMatch(JSON.stringify(result), /Files changed/);
    if (reset === "compaction") assert.match(JSON.stringify(result), /After compaction/);
    assert.deepEqual(run.project(modified, true, now + 1), result);
    assert.deepEqual(run.project(result, true, now + 2), result);
    assert.deepEqual(modified, original);
  });

  test(`${reset} retires just the checkpoint text when a prompt section was attached`, () => {
    const run = new Run(on, undefined, 0);
    run.noteTool("edit", false);
    const first = run.project([head, prompt, read(10)], true, 1_000);
    const note = first.at(-1)!;
    assert.equal(note.role, "system");
    const sections = { external: "Preserve me", old: null };
    const modified = [...first.slice(0, -1), { ...note, sections }];
    run.compacted = reset === "compaction";
    const now = run.compacted ? 2_000 : run.deadline;
    const result = run.project(modified, true, now);
    assert.deepEqual(result.at(-1), { ...note, sections, content: "" });
    assert.deepEqual(run.project(result, true, now + 1), result);
  });
}

test("retry keeps the compaction reminder when a different system note ends the request", () => {
  const run = new Run(on, undefined, 0);
  const other = { role: "system", content: "Other extension", timestamp: 20 } as const;
  const messages = [head, prompt, read(10), other];
  run.compacted = true;
  const first = run.project(messages, true, 1_000);
  assert.match(JSON.stringify(first[0]), /After compaction/);
  assert.deepEqual(first.at(-1), other);
  run.noteAssistant(answer("Transient", { stopReason: "error" }));
  assert.deepEqual(run.project(first, true, 110_000), first);
  assert.deepEqual(run.project(messages, true, 111_000), first);
  const next = run.project([...messages, read(21)], true, 112_000);
  assert.match(JSON.stringify(next.at(-1)), /10%/);
  assert.doesNotMatch(JSON.stringify(next), /After compaction/);
});

test("only current scheduler entries receive instructions, never history, unrelated messages or expired tasks", () => {
  const run = new Run(on, undefined, 100);
  const old = reminder("Old deadline and automatic continuations remaining", 20);
  const unrelated = { ...old, customType: "other", content: "Keep this message" };
  const active = answer("Checking", { endTurn: false });
  run.noteAssistant(active);
  const scheduler = run.continuation(boundary(active), 200)!;
  assert.ok(scheduler.content);
  assert.doesNotMatch(scheduler.content, /follow|continue|deadline|Time:/i);
  const current = nextCycle(run, scheduler.content, 205);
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

test("Adaptive reserves once, then requires a new cycle, parent and matching projected pair", () => {
  for (const kind of [
    "no cycle",
    "wrong parent",
    "changed reply",
    "changed barrier",
    "match",
  ]) {
    const run = new Run({ ...on, limit: 1 }, undefined, 0);
    const reply = answer("Checking", { endTurn: false, responseId: "id" });
    run.noteAssistant(reply);
    const event = boundary(reply);
    const { content } = run.continuation(event, 100, "parent")!;
    assert.ok(content);
    assert.equal(run.continuation(event, 100, "parent"), undefined);
    const resumes = run.adaptive!.resumes;
    assert.equal(resumes.proposed, 1);
    assert.equal(resumes.observed, 0);
    const entry =
      kind === "no cycle"
        ? reminder(content, 101)
        : nextCycle(run, content, 101, kind === "wrong parent" ? "old" : "parent");
    if (kind === "changed reply") reply.responseId = "other";
    if (kind === "changed barrier") entry.content = "Another extension";
    const context = [head, prompt, reply, entry];
    const first = run.project(context, false, 110);
    assert.deepEqual(run.project(context, false, 5000), first);
    assert.equal(resumes.observed, Number(kind === "match"));
    assert.equal(resumes.unconfirmed, Number(kind !== "match"));
    assert.equal(resumes.replies, 0);
    assert.equal(
      JSON.stringify(first).includes("automated continuation"),
      kind === "match",
    );
    run.noteAssistant(answer("Transient", { stopReason: "error" }));
    assert.equal(resumes.replies, 0);
    assert.deepEqual(run.project(context, false, 6000), first);
    run.noteAssistant(answer("Finished"));
    run.noteAssistant(answer("Another"));
    resumes.finish();
    assert.equal(resumes.replies, Number(kind === "match"));
    assert.equal(resumes.notObserved, 0);
    assert.equal(run.used, 1);
  }
});

test("a compaction checkpoint at the prompt survives retries without moving to later turns", () => {
  const run = new Run(on, undefined, 0);
  run.compacted = true;
  const before = [head, prompt];
  const first = run.project(before, false, 109_000);
  assert.match(JSON.stringify(first[0]), /After compaction.*10%/);
  assert.deepEqual(run.project(before, false, 110_000), first);
  assert.deepEqual(run.project(first, false, 115_000), first);
  run.noteAssistant(answer("Transient", { stopReason: "error" }));
  assert.deepEqual(run.project(before, false, 115_500), first);
  assert.equal(run.adaptive!.stats.checkpoints, 1);
  run.noteAssistant(answer("Step"));
  const next = run.project([...before, read(5)], false, 116_000);
  assert.doesNotMatch(JSON.stringify(next), /After compaction|10%/);
  assert.doesNotMatch(
    JSON.stringify(run.project(before, false, 120_000)),
    /After compaction|10%|<!--pi-insistent:/,
  );
});

test("system updates alone keep a summary retry stable and cannot hide new input", () => {
  const update = { role: "system" as const, timestamp: 600, content: "Tools changed" };
  for (const original of [[], [update]]) {
    const run = new Run(on, undefined, 0);
    run.noteTool("edit", false);
    run.compacted = true;
    const first = run.project([head, summary, ...original], true, 1_000);
    assert.match(JSON.stringify(first[0]), /After compaction.*Files changed/);
    run.noteAssistant(answer("Transient", { stopReason: "error" }));
    for (const retry of [[{ ...update, timestamp: 700 }], [], [update]]) {
      const request = [head, summary, ...retry];
      const projected = run.project(request, true, 110_000);
      assert.deepEqual(projected[0], first[0]);
      assert.deepEqual(projected.slice(1), request.slice(1));
    }
    const next = run.project([head, summary, prompt, update], true, 111_000);
    assert.doesNotMatch(JSON.stringify(next), /After compaction|Files changed/);
    assert.match(JSON.stringify(next[0]), /10%/);
    assert.equal(run.adaptive!.stats.checkpoints, 1);
    assert.equal(run.used, 0);
  }
});

for (const incremental of [false, true]) {
  test(`system updates cannot change the retained tool on a summary retry (incremental ${incremental})`, () => {
    const update = { role: "system" as const, timestamp: 600, content: "Tools changed" };
    for (const original of [[], [update]]) {
      const run = new Run(on, undefined, 0);
      run.compacted = true;
      const first = run.project(
        [head, summary, read(5), ...original],
        incremental,
        1_000,
      );
      run.noteAssistant(answer("Transient", { stopReason: "error" }));
      for (const retry of [[update], []]) {
        const request = [head, summary, read(5), ...retry];
        const projected = run.project(request, incremental, 110_000);
        assert.deepEqual(projected[0], first[0]);
        assert.equal(JSON.stringify(projected).match(/After compaction/g)?.length, 1);
        if (retry.length) assert.deepEqual(projected.at(-1), update);
      }
      const withUpdate = [...first, update];
      assert.deepEqual(run.project(withUpdate, incremental, 110_000), withUpdate);
      const other = { ...read(5), toolCallId: "another" };
      const next = run.project([head, summary, other, update], incremental, 111_000);
      assert.doesNotMatch(JSON.stringify(next), /After compaction/);
      assert.match(JSON.stringify(next), /10%/);
      assert.equal(run.adaptive!.stats.checkpoints, 1);
      assert.equal(run.used, 0);
    }
  });
}

for (const trailingSystem of [false, true]) {
  test(`a retry binds a compaction reminder to the exact summary (trailing system ${trailingSystem})`, () => {
    const update = trailingSystem
      ? [{ role: "system" as const, timestamp: 600, content: "External update" }]
      : [];
    for (const replacement of [
      { ...summary, summary: "Replaced state" },
      { ...summary, summary: "Original state\ud800" },
      { ...summary, tokensBefore: 35000 },
      { ...summary, timestamp: 501 },
      undefined,
    ]) {
      const run = new Run(on, undefined, 0);
      run.noteTool("write", false);
      run.compacted = true;
      const first = run.project([head, summary, ...update], true, 1_000);
      assert.match(JSON.stringify(first[0]), /After compaction.*Files changed/);
      run.noteAssistant(answer("Transient", { stopReason: "error" }));
      assert.deepEqual(run.project(structuredClone(first), true, 2_000), first);
      const changed = [first[0]!, ...(replacement ? [replacement] : []), ...update];
      const retry = run.project(changed, true, 3_000);
      assert.doesNotMatch(JSON.stringify(retry[0]), /After compaction|Files changed/);
      assert.deepEqual(retry.slice(1), changed.slice(1));
      assert.equal(run.adaptive!.stats.checkpoints, 1);
      assert.equal(run.used, 0);
    }
  });
}

test("a newly visible summary cannot inherit a checkpoint from an ambiguous context", () => {
  for (const previous of [[], [{ ...summary, summary: "Other" }, summary]]) {
    const run = new Run(on, undefined, 0);
    run.compacted = true;
    const first = run.project([head, ...previous, read(5)], false, 1_000);
    assert.match(JSON.stringify(first.at(-1)), /After compaction/);
    run.noteAssistant(answer("Transient", { stopReason: "error" }));
    const changed = first.toSpliced(1, previous.length, summary);
    const result = run.project(changed, false, 2_000);
    assert.deepEqual(result, changed.slice(0, -1));
    assert.equal(run.adaptive!.stats.checkpoints, 1);
  }
});

for (const incremental of [false, true]) {
  test(`replacing the summary retires only its own retained tool note (incremental ${incremental})`, () => {
    const run = new Run(on, undefined, 0);
    run.compacted = true;
    const first = run.project([head, summary, read(5)], incremental, 1_000);
    assert.match(JSON.stringify(first.at(-1)), /After compaction/);
    run.noteAssistant(answer("Next"));
    run.noteTool("edit", false);
    const next = run.project([...first, read(6)], incremental, 2_000);
    assert.match(JSON.stringify(next.at(-1)), /Files changed/);
    const updated = next.with(1, { ...summary, summary: "Replaced" });
    const changed = run.project(updated, incremental, 3_000);
    assert.doesNotMatch(JSON.stringify(changed), /After compaction/);
    assert.deepEqual(changed, updated.toSpliced(3, 1));
    assert.deepEqual(run.project(updated, incremental, 4_000), changed);
    assert.deepEqual(run.project(changed, incremental, 5_000), changed);
  });
}

test("a modified separator on retry cannot reuse the reminder or claim the next reply", () => {
  for (const change of [{ content: "Other reminder" }, { details: { other: true } }]) {
    const run = new Run(on, undefined, 0);
    const reply = answer("Checking", { endTurn: false });
    run.noteAssistant(reply);
    const proposal = run.continuation(boundary(reply), 100)!;
    const entry = nextCycle(run, proposal.content!, 101);
    const history = [head, prompt, reply];
    const first = run.project([...history, entry], false, 200);
    assert.match(JSON.stringify(first.at(-1)), /automatic continuations remaining/i);
    assert.deepEqual(run.project(first, false, 300), first);
    run.noteAssistant(answer("Transient", { stopReason: "error" }));
    const altered = run.project([...history, { ...entry, ...change }], false, 400);
    assert.doesNotMatch(JSON.stringify(altered), /automatic continuations remaining/i);
    run.noteAssistant(answer("Finished"));
    assert.equal(run.adaptive!.resumes.observed, 1);
    assert.equal(run.adaptive!.resumes.replies, 0);
    assert.equal(run.used, 1);
  }
});

test("a retry of an unchanged tool context cannot introduce a clock tick or consume a warning", () => {
  for (const incremental of [false, true]) {
    const run = new Run(on, undefined, 0);
    const before = [head, prompt, read(10)];
    const first = run.project(before, incremental, 1000);
    run.noteAssistant(answer("Transient", { stopReason: "error" }));
    assert.deepEqual(run.project(before, incremental, 110_000), first);
    const after = run.project([...before, read(11)], incremental, 111_000);
    assert.deepEqual(after.slice(0, first.length), first);
    assert.match(JSON.stringify(after.at(-1)), /00:01:51 UTC.*10%/);
  }
});

test("the first prompt keeps its prefix on late retries, even before any clock note", () => {
  const run = new Run(on, undefined, 0);
  const first = run.project([head, prompt], false, 0);
  assert.deepEqual(run.project([head, prompt], false, 109_000), first);
  const next = run.project([head, prompt, read(10)], false, 111_000);
  assert.match(JSON.stringify(next.at(-1)), /00:01:51 UTC.*10%/);
});

test("successful bash carries no semantic claim, and the same update can follow a useful read", () => {
  const run = new Run(on, undefined, 0);
  run.noteTool("bash", false);
  const projected = run.project(
    [head, prompt, { ...read(10), toolName: "bash" }],
    false,
    1000,
  );
  assert.equal(projected.length, 3);
  assert.doesNotMatch(JSON.stringify(projected), /Files changed|tests passed/i);
  const reply = answer("Checking", { endTurn: false });
  run.noteAssistant(reply);
  assert.ok(run.continuation(boundary(reply), 1001)?.content);
  run.noteTool("read", false);
  run.noteAssistant(reply);
  assert.ok(run.continuation(boundary(reply), 1002)?.content);
});

test("Strata and other chat profiles share one stable checkpoint per batch with limit zero", () => {
  let firstNote: string | undefined;
  for (const id of ["strata", "other"]) {
    const model = { provider: "strata-engine", api: "openai-completions", id };
    const run = new Run({ ...on, limit: 0 }, undefined, 0, false, model);
    const first = [head, prompt, read(5)];
    for (let n = 0; n < 7; n++) run.noteTool("read", false);
    assert.equal(run.project(first, false, 1_000).length, first.length);
    const batch = [
      ...first,
      { ...read(6), toolName: "edit" },
      { ...read(7), isError: true },
    ];
    run.noteTool("edit", false);
    run.noteTool("read", true);
    run.compacted = true;
    const context = run.project(batch, false, 2_000);
    const note = JSON.stringify(context.at(-1));
    firstNote ??= note;
    assert.equal(note, firstNote);
    assert.match(note, /reconcile the summary.*failure.*focused test or inspection/);
    assert.match(note, /A denial is not permission/);
    assert.match(note, /Progress checkpoint.*requested outcome/);
    assert.equal(context.length, batch.length + 1);
    assert.doesNotMatch(JSON.stringify(context), /<!--pi-insistent:|tests passed/);
    assert.deepEqual(run.project(batch, false, 3_000), context);
    assert.equal(run.adaptive!.stats.checkpoints, 1);
    assert.equal(run.used, 0);
  }
});
