import assert from "node:assert/strict";
import { test } from "node:test";
import {
  change,
  COMMANDS,
  DEFAULTS,
  parseMode,
  restore,
  STATE,
} from "../src/settings.ts";

test("persistence is off by default; only on and off select its state", () => {
  assert.equal(DEFAULTS.mode, "off");
  assert.equal(change(DEFAULTS, "")?.mode, "on");
  const enabled = change(DEFAULTS, "ON")!;
  assert.equal(enabled.mode, "on");
  assert.equal(enabled.limit, 10);
  assert.deepEqual(change(enabled, "on"), enabled);
  assert.equal(change(enabled, "")?.mode, "off");
  assert.equal(change(enabled, "off")?.mode, "off");
  assert.deepEqual(Object.keys(COMMANDS), ["on", "off", "status", "limit", "budget"]);
});

test("legacy strategies are accepted only when restoring, preserving branch overrides", () => {
  for (const mode of ["adaptive", "codex"]) {
    assert.equal(parseMode(mode), undefined);
    assert.equal(change(DEFAULTS, mode), undefined);
    const data = { mode, limit: 20, minutes: 45 };
    const saved = restore([{ type: "custom", customType: STATE, data }]);
    assert.deepEqual(saved, { mode: "on", limit: 20, minutes: 45 });
    assert.equal(data.mode, mode);
  }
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
    data: { mode: "on", limit: 5, minutes: 50 },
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
