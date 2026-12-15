import assert from "node:assert/strict";
import { test } from "node:test";
import { change, DEFAULTS, restore, STATE } from "../src/settings.ts";

test("default is off, and a bare toggle or on never opts a new user into local catalog reads", () => {
  assert.equal(DEFAULTS.mode, "off");
  assert.equal(change(DEFAULTS, "")?.mode, "adaptive");
  assert.equal(change(DEFAULTS, "ON")?.mode, "adaptive");
  const enabled = change(DEFAULTS, "codex")!;
  assert.equal(change(enabled, "on")?.mode, "codex");
  assert.equal(change(enabled, "")?.mode, "off");
});

test("reject ambiguous commands, unbounded budgets and out-of-range counts", () => {
  for (const bad of [
    "auto",
    "off later",
    "limit -1",
    "limit 21",
    "limit 1.5",
    "budget 0",
    "budget infinity",
    "budget 1441",
    "budget 1.5",
  ]) {
    assert.equal(change(DEFAULTS, bad), undefined, bad);
  }
  assert.equal(change(DEFAULTS, "limit 0")?.limit, 0);
  assert.equal(change(DEFAULTS, "limit 20")?.limit, 20);
  const capped = change(DEFAULTS, "budget 1440")!;
  assert.equal(capped.minutes, 1440);
  assert.deepEqual(change(capped, "budget default"), DEFAULTS);
});

test("restore the last settings on the current branch; malformed state fails closed", () => {
  const entry = {
    type: "custom",
    customType: STATE,
    data: { mode: "adaptive", limit: 5, minutes: 50 },
  };
  assert.equal(restore([]).mode, "off");
  assert.deepEqual(
    restore([entry, { ...entry, customType: "other", data: {} }]),
    entry.data,
  );
  assert.equal(
    restore([entry, { ...entry, data: { mode: "codex", limit: Infinity } }]).mode,
    "off",
  );
  assert.deepEqual(restore([entry, { ...entry, data: DEFAULTS }]), {
    ...DEFAULTS,
    minutes: undefined,
  });
});
