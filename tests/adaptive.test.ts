import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AdaptiveTurn } from "../src/adaptive.ts";
import { parsePolicy } from "../src/codex.ts";
import { profileFor } from "../src/profile.ts";
import { Run } from "../src/run.ts";
import { DEFAULTS } from "../src/settings.ts";
import { adaptiveStatus } from "../src/status.ts";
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

test("prose, bare markers, examples and mixed text are not rewritten or restarted", () => {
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
    answer(`    Check output\n${tag}`),
    answer(`<think>Check output\n${tag}`),
    answer("", { content: [{ type: "thinking", thinking: text }] }),
    answer("", { content: [block, { type: "text", text: "More" }] }),
    answer("", { content: [{ type: "text", text: "Before" }, block] }),
  ]) {
    assert.equal(run.noteAssistant(reply), undefined);
    assert.equal(run.continuation(boundary(reply), 1), undefined);
  }
  assert.equal(run.used, 0);
});

test("blank lines between progress and control normalize to the same update", () => {
  for (const gap of ["\n\n", "\r\n\r\n", "\n \t \n\t\n\r\n"]) {
    const run = new Run(on, undefined, 0);
    const tag = marker(run);
    const reply = answer(`   Check output.${gap}   ${tag}\n`);
    const cleaned = run.noteAssistant(reply)?.message;
    assert.deepEqual(cleaned, answer("Check output."));
    assert.ok(run.continuation(boundary(cleaned), 1)?.content);
    const repeated = finish(run, answer(`Check output.\n${tag}`));
    assert.match(run.continuation(repeated, 2)!.stopped!, /repeated/);
    assert.equal(run.used, 1);
    assert.equal(run.adaptive!.stats.accepted, 1);
    assert.equal(run.adaptive!.stats.rejected, 1);
  }
});

test("two or three progress lines are cleaned together and the entire update guards against repetition", () => {
  const run = new Run({ ...on, limit: 5 }, undefined, 0);
  const tag = marker(run);
  const verify = "I will verify `result.txt` next.";
  const updates = [
    `Wrote the file.\n${verify}`,
    `Wrote the file.\nChecked its size.\n${verify}`,
    `Wrote the file.\nChecked its contents.\n${verify}`,
  ];
  for (const text of updates) {
    const reply = answer(`${text}\n${tag}`);
    const cleaned = run.noteAssistant(reply)?.message;
    assert.deepEqual(cleaned, answer(text));
    assert.ok(run.continuation(boundary(cleaned), 1)?.content);
  }
  const repeated = answer(
    ` Wrote the file.\r\n\r\nChecked its contents.  \r\n   ${verify}\r\n \t\r\n${tag}</think>`,
    { api: "openai-completions" },
  );
  const cleaned = run.noteAssistant(repeated)?.message;
  assert.deepEqual(cleaned?.content, [{ type: "text", text: updates.at(-1) }]);
  assert.match(run.continuation(boundary(cleaned), 2)!.stopped!, /repeated/);
  assert.equal(run.used, 3);
});

test("every progress line must be plain, unambiguous and within the three-line limit", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const stale = marker(new Run(on, undefined, 0));
  const invalid = [
    "    code",
    " \tcode",
    "  > quote",
    "```ts",
    "~~~",
    "Example:",
    "Sample：",
    "**Example:**",
    "## Example",
    "<!--pi-insistent:continue:bad-->",
    "<think>x</think>",
    "\u200b",
    stale,
  ];
  const bodies = [
    "First\nSecond\nThird\nFourth",
    "First\n\nSecond\nThird\n\nFourth",
    `Check\n${tag}`,
  ];
  for (const line of invalid) {
    bodies.push(`${line}\nCheck`, `Check\n${line}\nNext`, `Check\n${line}`);
  }
  for (const body of bodies) {
    const reply = answer(`${body}\n${tag}`);
    assert.equal(run.noteAssistant(reply), undefined);
    assert.equal(run.continuation(boundary(reply), 1), undefined);
  }
  assert.equal(run.used, 0);
  assert.equal(run.adaptive!.stats.rejected, bodies.length);
});

test("multi-line cleanup does not override final signals, tools, replacement, or a queued prompt", () => {
  const run = new Run(on, undefined, 0);
  const progress = "Finished the first pass.\nChecking the result.";
  const text = `${progress}\n${marker(run)}`;
  const call = {
    type: "toolCall" as const,
    id: "1",
    name: "read",
    arguments: { path: "test" },
  };
  const tools = run.noteAssistant(
    answer("", { stopReason: "toolUse", content: [{ type: "text", text }, call] }),
  )?.message;
  assert.deepEqual(tools?.content, [{ type: "text", text: progress }, call]);
  assert.equal(run.continuation(boundary(tools), 1), undefined);
  const final = run.noteAssistant(answer(text, { endTurn: true }))?.message;
  assert.deepEqual(final, answer(progress, { endTurn: true }));
  assert.equal(run.continuation(boundary(final), 1), undefined);
  run.noteAssistant(answer(text));
  assert.equal(
    run.continuation(boundary(answer("Finished the first pass.\nDifferent.")), 1),
    undefined,
  );
  const queued = finish(run, answer(text));
  queued.context.pendingMessages.push({ role: "user", content: "Wait", timestamp: 124 });
  assert.equal(run.continuation(queued, 1), undefined);
  assert.equal(run.used, 0);
  assert.equal(run.adaptive!.stats.rejected, 4);
});

test("marker diagnostics distinguish no visible marker, a different task and malformed controls", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const stale = marker(new Run(on, undefined, 0));
  const privateText = "Private work";
  const malformed = "<!--pi-insistent:continue:bad-->";
  for (const reply of [
    answer(privateText),
    answer("", {
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: tag },
        { type: "toolCall", id: "call", name: "read", arguments: { path: stale } },
      ],
    }),
    answer(`${privateText}\n${stale}`),
    answer(`${privateText}\n${malformed}`),
    answer(`${privateText}\n${tag.slice(0, -3)}`),
    answer(`${privateText}\n${tag}\nExtra text.`),
  ]) {
    assert.equal(run.noteAssistant(reply), undefined);
    assert.equal(run.continuation(boundary(reply), 1), undefined);
  }
  const status = adaptiveStatus(run.adaptive!, 10);
  assert.match(status, /Marker checks: 6 · 2 absent · 1 mismatched · 3 malformed/);
  assert.match(status, /1 detected · 0 accepted · 1 rejected \(format: 1\)/);
  assert.doesNotMatch(status, /Private work|pi-insistent:continue/);
  assert.equal(run.used, 0);
});

test("blank separators do not bypass native final signals, tool handling or the deadline", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const chat = { api: "openai-completions" } as const;
  const text = `Check output.\r\n \t\r\n${tag}</think>`;
  const call = {
    type: "toolCall" as const,
    id: "1",
    name: "read",
    arguments: { path: tag },
  };
  const toolReply = answer("", {
    ...chat,
    stopReason: "toolUse",
    content: [{ type: "text", text }, call],
  });
  const toolResult = run.noteAssistant(toolReply)?.message;
  assert.deepEqual(toolResult?.content, [{ type: "text", text: "Check output." }, call]);
  assert.equal(run.continuation(boundary(toolResult), 1), undefined);
  const final = run.noteAssistant(answer(text, { ...chat, endTurn: true }))?.message;
  assert.deepEqual(final, answer("Check output.", { ...chat, endTurn: true }));
  assert.equal(run.continuation(boundary(final), 2), undefined);
  const late = finish(run, answer(text, chat));
  assert.match(run.continuation(late, run.deadline)!.stopped!, /time budget/);
  assert.equal(run.used, 0);
  assert.equal(run.adaptive!.stats.rejected, 3);
});

test("an otherwise isolated record with leading blank lines is cleaned but never authorizes continuation", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  for (const progress of ["Check output.", "Check output.\nVerify the file."]) {
    const original = answer(`\r\n \t\r\n${progress}\r\n\r\n${tag}`);
    const cleaned = run.noteAssistant(original)?.message;
    assert.deepEqual(cleaned, answer(progress));
    assert.notDeepEqual(original, cleaned);
    assert.equal(run.continuation(boundary(cleaned), 1), undefined);
  }
  assert.equal(run.adaptive!.rejections.get("format"), 2);
  assert.equal(run.adaptive!.stats.malformed, 2);
  assert.equal(run.adaptive!.stats.accepted, 0);
  assert.equal(run.used, 0);
});

test("blank lines never turn quoted examples, code, ambiguous controls or stale markers into requests", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const stale = marker(new Run(on, undefined, 0));
  for (const text of [
    `\n\n${tag}`,
    `\n    code\n\n${tag}`,
    `> Quote\n\n${tag}`,
    `\`\`\`md\n\n${tag}\n\`\`\``,
    `~~~\n\n${tag}`,
    `Sample:\nCheck output.\n\n${tag}`,
    `Check output.\n\n${tag}\nExtra text.`,
    `Check output.\n\n${tag}\n${tag}`,
    `Check output.\n\n${stale}`,
    `Check output.\n\n${stale}\n\n${tag}`,
    `Check output.\n\n${tag}\n\n</think>`,
    `Check output.\n\n${tag}</think></think>`,
    `Check output.\n\n    ${tag}`,
    ` \tCheck output.\n${tag}`,
    `Check output.\n \t${tag}`,
    `Check output.\n\n  \t${tag}`,
    `Check output.\n\u200b\n${tag}`,
  ]) {
    const reply = answer(text, { api: "openai-completions" });
    assert.equal(run.noteAssistant(reply), undefined, JSON.stringify(text));
    assert.equal(run.continuation(boundary(reply), 1), undefined);
  }
  assert.equal(run.used, 0);
});

test("only Chat Completions tolerates a single trailing think artifact on an otherwise exact record", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const chat = { api: "openai-completions" } as const;
  for (const [i, suffix] of ["</think>", "  </think>", "\r\n </think>\n"].entries()) {
    const text = `Check ${i}\r\n ${tag}${suffix}`;
    assert.equal(run.noteAssistant(answer(text, { api: "openai-responses" })), undefined);
    const reply = answer(text, chat);
    const cleared = run.noteAssistant(reply)!.message;
    assert.deepEqual(cleared.content, [{ type: "text", text: `Check ${i}` }]);
    assert.ok(run.continuation(boundary(cleared), i)?.content);
  }
  for (const content of [
    `Check\n${tag}</think></think>`,
    `Check\n${tag}\n</think>\nFinal`,
    `Check\n${tag}\n\n</think>`,
    `Check\n${tag}\n</reasoning>`,
    `Check\n${tag} comment`,
    `Check\n    ${tag}`,
    `Check\n\`${tag}\``,
    `Check\n${tag}\n${tag}`,
    `> Check\n${tag}</think>`,
    `<think>Check\n${tag}</think>`,
  ]) {
    const reply = answer(content, chat);
    assert.equal(run.noteAssistant(reply), undefined);
    assert.equal(run.continuation(boundary(reply), 5), undefined);
  }
  assert.equal(run.adaptive!.stats.accepted, 3);
});

test("cleaning a valid control record never restarts tools or incomplete responses", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const call = {
    type: "toolCall" as const,
    name: "read",
    id: "1",
    arguments: { path: tag },
  };
  const progress = { type: "text" as const, text: "Check output" };
  const text = `Check output\n${tag}`;
  const reasons = [
    "length",
    "aborted",
    "error",
    "pending",
    "deferred",
    "toolUse",
    "stop",
  ] as const;
  for (const stopReason of reasons) {
    const tools = stopReason === "stop" || stopReason === "toolUse" ? [call] : [];
    const reply = answer("", { stopReason, content: [{ ...progress, text }, ...tools] });
    const cleaned = run.noteAssistant(reply)!.message;
    assert.deepEqual(cleaned, { ...reply, content: [progress, ...tools] });
    assert.deepEqual(reply.content[0], { ...progress, text });
    assert.equal(run.continuation(boundary(cleaned), 1), undefined);
  }
  assert.equal(run.used, 0);
  assert.equal(run.adaptive!.stats.rejected, reasons.length);
  assert.equal(run.adaptive!.stats.accepted, 0);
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
  const replaced = answer("", {
    content: [{ ...signed("unknown"), text: "Check output" }],
  });
  run.noteAssistant(answer(text));
  assert.equal(run.continuation(boundary(replaced), 1), undefined);
  run.noteAssistant(answer(text));
  assert.equal(run.continuation(boundary(answer("Replaced")), 1), undefined);
  assert.equal(
    run.continuation({ ...finish(run, answer(text)), continue: true }, 1),
    undefined,
  );
  const event = finish(run, answer(text));
  event.context.pendingMessages.push({ role: "user", content: "Wait", timestamp: 124 });
  assert.equal(run.continuation(event, 1), undefined);
  assert.equal(run.adaptive!.rejections.get("response replaced"), 2);
  assert.equal(run.adaptive!.rejections.get("another continuation"), 1);
  assert.equal(run.adaptive!.rejections.get("pending messages"), 1);
  // Even an identical timestamp and text cannot carry a signal into another reply.
  assert.equal(run.continuation(finish(run, answer("Check output")), 1), undefined);
  assert.equal(run.used, 0);
});

test("adaptive profiles customize wording only after routing; a matching name alone cannot select one", () => {
  const strata = { provider: "strata-engine", api: "openai-completions", id: "strata" };
  assert.equal(profileFor(strata), "Strata chat");
  assert.equal(profileFor({ ...strata, provider: "other" }), "Chat Completions");
  assert.equal(profileFor({ ...strata, id: "strata-other" }), "Chat Completions");
  assert.equal(profileFor({ ...strata, api: "openai-responses" }), "Responses");
  assert.equal(profileFor({ ...strata, api: "custom" }), "portable");
  const named = new Run(on, undefined, 0, false, { ...strata, id: "gpt-6.3-astra" });
  assert.equal(named.codex, undefined);
  assert.match(guidance(named), /check each requested outcome/);
  assert.doesNotMatch(guidance(named), /persistent_mode|disabled|Choose one/);
  const disabled = new Run({ ...on, limit: 0 }, undefined, 0, false, strata);
  assert.doesNotMatch(guidance(disabled), /control lines|marker|pi-insistent:continue/);
  assert.equal(disabled.adaptive!.stats.offered, 0);
  assert.equal(
    disabled.noteAssistant(answer(`Check output.\n${marker(named)}`)),
    undefined,
  );
  assert.equal(disabled.adaptive!.stats.checks, 0);
});

test("Responses evidence requires a completed envelope for this API, provider, model, ID and request", () => {
  const target = { provider: "sample", api: "openai-responses", id: "local" };
  const run = new Run(on, undefined, 0, false, target);
  const reply = answer("Private", {
    provider: target.provider,
    model: target.id,
    api: target.api,
    responseId: "resp_1",
  });
  const response = { id: reply.responseId, status: "completed", end_turn: false };
  const envelope = { type: "response.completed", response };
  const event = {
    type: "provider_stream_event",
    model: reply.model,
    provider: reply.provider,
    api: reply.api,
    data: envelope,
  } as const;
  for (const invalid of [
    { ...event, api: "openai-codex-responses" },
    { ...event, model: "other" },
    { ...event, provider: "other" },
    { ...event, data: null },
    { ...event, data: { ...envelope, type: "response.incomplete" } },
    ...[
      { status: "incomplete" },
      { id: "wrong" },
      { id: undefined },
      { id: "  " },
      { end_turn: "false" },
      { end_turn: 0 },
    ].map((fields) => ({
      ...event,
      data: { ...envelope, response: { ...response, ...fields } },
    })),
  ]) {
    guidance(run);
    run.adaptive!.noteStream(invalid);
    assert.equal(run.continuation(finish(run, reply), 1), undefined);
  }
  run.adaptive!.noteStream(event);
  guidance(run);
  assert.equal(run.continuation(finish(run, reply), 1), undefined);
  guidance(run);
  run.adaptive!.noteStream(event);
  assert.equal(run.continuation(finish(run, { ...reply, endTurn: true }), 1), undefined);
  guidance(run);
  run.adaptive!.noteStream(event);
  assert.ok(run.continuation(finish(run, reply), 1)?.content);
  assert.equal(run.adaptive!.stats.endTurn, 1);
  assert.equal(reply.endTurn, undefined);
});

test("a native signal takes credit over a marker, but a matched final signal still vetoes it", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  const update = answer(`Private progress\n${tag}`, {
    api: "openai-responses",
    responseId: "resp_1",
  });
  const event = {
    type: "provider_stream_event",
    model: update.model,
    provider: update.provider,
    api: update.api,
    data: {
      type: "response.completed",
      response: { status: "completed", id: update.responseId, end_turn: true },
    },
  } as const;
  run.adaptive!.noteStream(event);
  const cleaned = run.noteAssistant(update)!.message;
  assert.equal(run.continuation(boundary(cleaned), 1), undefined);
  guidance(run);
  run.adaptive!.noteStream(event);
  assert.equal(
    run.continuation(finish(run, { ...update, endTurn: false }), 2),
    undefined,
  );
  guidance(run);
  assert.ok(run.continuation(finish(run, { ...update, endTurn: false }), 3)?.content);
  const status = adaptiveStatus(run.adaptive!, 3000);
  assert.match(status, /3 detected · 0 accepted · 3 rejected \(provider signal: 3\)/);
  assert.match(status, /endTurn 1 · commentary 0 · marker 0/);
  assert.doesNotMatch(status, /Private progress|resp_1|pi-insistent:/);
});

test("Adaptive ignores Responses-shaped signatures from opaque adapters", () => {
  const run = new Run(on, undefined, 0);
  const reply = answer("", {
    api: "opaque",
    content: [
      {
        type: "text",
        text: "Working",
        textSignature: JSON.stringify({ v: 1, id: "m", phase: "commentary" }),
      },
    ],
  });
  assert.equal(run.continuation(finish(run, reply), 1), undefined);
});

test("a native candidate belongs to the last response even at equal timestamps", () => {
  for (const responseId of ["id", undefined]) {
    const first = answer("First", { endTurn: false, responseId });
    const run = new Run(on, undefined, 0);
    run.noteAssistant(first);
    run.noteAssistant(answer("Second", { responseId: responseId && "next" }));
    assert.equal(run.continuation(boundary(first), 1), undefined);
  }
});

test("a new projection invalidates even a native signal with a reused ID", () => {
  const run = new Run(on, undefined, 0);
  const reply = answer("Update", { endTurn: false, responseId: "reused" });
  guidance(run);
  run.noteAssistant(reply);
  guidance(run);
  assert.equal(run.continuation(boundary(reply), 1), undefined);
  assert.ok(run.continuation(finish(run, reply), 2)?.content);
});

test("a later handler cannot attach a native continuation or strip a final veto", () => {
  for (const original of [answer("Plain"), answer("Done", { endTurn: true })]) {
    const run = new Run(on, undefined, 0);
    run.noteAssistant(original);
    assert.equal(
      run.continuation(boundary({ ...original, endTurn: false }), 1),
      undefined,
    );
  }
});

test("contradictory completed Responses envelopes cannot authorize a continuation", () => {
  const target = { provider: "sample", api: "openai-responses", id: "local" };
  const run = new Run(on, undefined, 0, false, target);
  guidance(run);
  const reply = answer("Private", {
    provider: target.provider,
    model: target.id,
    api: target.api,
    responseId: "same",
  });
  for (const end_turn of [true, false]) {
    run.adaptive!.noteStream({
      type: "provider_stream_event",
      provider: reply.provider,
      api: reply.api,
      model: reply.model,
      data: {
        type: "response.completed",
        response: { status: "completed", id: reply.responseId, end_turn },
      },
    });
  }
  assert.equal(run.continuation(finish(run, reply), 1), undefined);
});

test("completed envelopes are single-use, including ID reuse and conflicting creation", () => {
  const run = new Run(on, undefined, 0);
  const reply = answer("Work", { api: "openai-responses", responseId: "same" });
  const emit = (type: string, id: string) =>
    run.adaptive!.noteStream({
      type: "provider_stream_event",
      model: reply.model,
      provider: reply.provider,
      api: reply.api,
      data: { type, response: { status: "completed", id, end_turn: false } },
    });
  guidance(run);
  emit("response.completed", "same");
  run.noteAssistant(reply);
  assert.equal(run.continuation(finish(run, reply), 1), undefined);
  guidance(run);
  emit("response.created", "foreign");
  emit("response.completed", "same");
  assert.equal(run.continuation(finish(run, reply), 2), undefined);
});

test("a contradictory terminal event invalidates an otherwise matching end_turn in either order", () => {
  const reply = answer("Partial", { api: "openai-responses", responseId: "same" });
  const completed = {
    type: "response.completed",
    response: { status: "completed", id: reply.responseId, end_turn: false },
  };
  for (const other of [
    { type: "response.failed" },
    { type: "response.incomplete" },
    { ...completed, response: { ...completed.response, status: "incomplete" } },
    { ...completed, response: { status: "completed", id: "another" } },
  ]) {
    for (const events of [
      [completed, other],
      [other, completed],
    ]) {
      const run = new Run(on, undefined, 0);
      guidance(run);
      for (const data of events)
        run.adaptive!.noteStream({
          type: "provider_stream_event",
          model: reply.model,
          provider: reply.provider,
          api: reply.api,
          data,
        });
      assert.equal(run.continuation(finish(run, reply), 1), undefined);
      assert.equal(run.adaptive!.stats.unmatched, 1);
    }
  }
});

test("completed Responses without a flag still allow the fallback, incomplete status never does", () => {
  for (const status of ["completed", "incomplete"]) {
    const run = new Run(on, undefined, 0);
    const reply = answer(`Progress\n${marker(run)}`, {
      api: "openai-responses",
      responseId: "same",
    });
    run.adaptive!.noteStream({
      type: "provider_stream_event",
      model: reply.model,
      provider: reply.provider,
      api: reply.api,
      data: { type: "response.completed", response: { id: "same", status } },
    });
    assert.equal(
      !!run.continuation(finish(run, reply), 1)?.content,
      status === "completed",
    );
  }
});

test("Strata Responses counts only correlated terminal warnings from this attempt", () => {
  const model = { provider: "strata-engine", id: "strata", api: "openai-responses" };
  const run = new Run(on, undefined, 0, false, model);
  const turn = run.adaptive!;
  const reply = answer(`Progress\n${marker(run)}`, {
    api: model.api,
    provider: model.provider,
    model: model.id,
    responseId: "current",
  });
  const post = (status: string, id = "current") =>
    turn.noteStream({
      api: reply.api,
      provider: reply.provider,
      model: reply.model,
      type: "provider_stream_event",
      data: {
        type: "response." + status,
        response: { id, status, strata_unread_tool_markup: { reason: "cut_off" } },
      },
    });
  post("completed", "other");
  assert.equal(run.continuation(finish(run, reply), 1), undefined);
  assert.equal(turn.stats.strataUnread, 0);
  guidance(run);
  post("incomplete");
  assert.equal(
    run.continuation(finish(run, { ...reply, stopReason: "length" }), 2),
    undefined,
  );
  assert.equal(turn.stats.strataUnread, 1);
  guidance(run);
  post("completed");
  turn.startAttempt();
  post("in_progress");
  assert.ok(run.continuation(finish(run, reply), 3)?.content);
  assert.equal(turn.stats.strataUnread, 1);
});

test("a conflicting Strata Responses ID with a warning counts as one uncorrelated reply", () => {
  const model = { provider: "strata-engine", id: "strata", api: "openai-responses" };
  const run = new Run(on, undefined, 0, false, model);
  const reply = answer(`Progress\n${marker(run)}`, {
    api: model.api,
    provider: model.provider,
    model: model.id,
    responseId: "current",
  });
  for (const id of ["current", "other"]) {
    run.adaptive!.noteStream({
      api: reply.api,
      provider: reply.provider,
      model: reply.model,
      type: "provider_stream_event",
      data: {
        type: "response.completed",
        response: {
          id,
          status: "completed",
          strata_rejected_tool_calls: id === "other" ? [{}] : undefined,
        },
      },
    });
  }
  assert.equal(run.continuation(finish(run, reply), 1), undefined);
  assert.equal(run.adaptive!.stats.strataRejected, 0);
  assert.equal(run.adaptive!.stats.unmatched, 1);
});

test("a replacement cannot erase tool use or change the text of a native update", () => {
  for (const original of [
    answer("Earlier", { endTurn: false }),
    answer("Text", { endTurn: false, stopReason: "length" }),
    answer("", {
      endTurn: false,
      content: [
        { type: "text", text: "Text" },
        { type: "toolCall", id: "c", name: "read", arguments: {} },
      ],
    }),
  ]) {
    const run = new Run(on, undefined, 0);
    run.noteAssistant(original);
    assert.equal(
      run.continuation(boundary(answer("Text", { endTurn: false })), 1),
      undefined,
    );
  }
});

test("an ID on the stream still protects a marker if a prior handler removes the ID", () => {
  for (const type of ["response.created", "response.completed"]) {
    const run = new Run(on, undefined, 0);
    const reply = answer(`Progress\n${marker(run)}`, { api: "openai-responses" });
    run.adaptive!.noteStream({
      type: "provider_stream_event",
      model: reply.model,
      provider: reply.provider,
      api: reply.api,
      data: {
        type,
        response: {
          id: "original",
          status: type === "response.completed" ? "completed" : "in_progress",
        },
      },
    });
    assert.equal(run.continuation(finish(run, reply), 1), undefined);
    assert.equal(run.adaptive!.stats.unmatched, 1);
  }
});

test("Adaptive checks the selected transport even if an earlier handler replaced the reply", () => {
  const target = { provider: "local", api: "openai-responses", id: "sample" };
  for (const fields of [
    { provider: "foreign" },
    { api: "other" },
    { model: "elsewhere" },
  ]) {
    const run = new Run(on, undefined, 0, false, target);
    const reply = answer(`Next\n${marker(run)}`, {
      ...target,
      model: target.id,
      ...fields,
    });
    const cleaned = run.noteAssistant(reply)!.message;
    assert.deepEqual(cleaned.content, [{ type: "text", text: "Next" }]);
    assert.equal(run.continuation(boundary(cleaned), 1), undefined);
  }
});

test("Adaptive requires a nonempty signature ID for a trusted commentary phase", () => {
  const run = new Run(on, undefined, 0);
  const reply = answer("", {
    api: "openai-responses",
    content: [
      {
        type: "text",
        text: "Work",
        textSignature: '{"v":1,"id":" ","phase":"commentary"}',
      },
    ],
  });
  assert.equal(run.continuation(finish(run, reply), 1), undefined);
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
  assert.equal(short.adaptive!.rejections.get("time budget reached"), 1);
  assert.equal(run.adaptive!.rejections.get("continuation limit reached"), 1);
});

test("status uses the default limit for a turn constructed without an explicit limit", () => {
  const turn = new AdaptiveTurn(undefined, 0, 1000);
  assert.equal(turn.limit, DEFAULTS.limit);
  assert.ok(adaptiveStatus(turn, 1).includes(`Reserved: 0/${DEFAULTS.limit}`));
});

test("status separates marker syntax, invalid records, native vetoes and unavailable offers", () => {
  const run = new Run(on, undefined, 0);
  const tag = marker(run);
  for (const body of [
    "Private\n<!--pi-insistent:continue:invalid-->",
    `Private\nTwo\nThree\nFour\n${tag}`,
    `    Private\n${tag}`,
    `> Private\n${tag}`,
    `Private\n${tag}\nSuffix`,
  ]) {
    assert.equal(run.continuation(finish(run, answer(body)), 1), undefined);
  }
  const text = `Private\n${tag}`;
  run.noteAssistant(
    answer("", {
      content: [
        { type: "text", text },
        { type: "text", text },
      ],
    }),
  );
  run.noteAssistant(answer(text, { endTurn: true }));
  run.noteAssistant(
    answer("", {
      content: [
        { type: "text", text },
        { type: "toolCall", name: "read", id: "c", arguments: { path: "private" } },
      ],
    }),
  );
  run.noteAssistant(answer(text));
  run.continuation(boundary(answer("Other")), 1);
  const status = adaptiveStatus(run.adaptive!, 10);
  assert.match(status, /6 malformed/);
  assert.match(status, /1 syntax · 5 invalid records/);
  for (const label of [
    "lines",
    "indentation",
    "Markdown",
    "multiple text blocks",
    "suffix",
  ])
    assert.ok(status.includes(`${label}: 1`), status);
  assert.match(status, /1 native veto · 1 tool · 1 response replaced/);
  assert.doesNotMatch(status, /Private|<!--|Suffix|read|private/);
  const noMarker = new Run({ ...on, limit: 0 }, undefined, 0);
  guidance(noMarker);
  noMarker.noteAssistant(answer("Plain"));
  assert.match(adaptiveStatus(noMarker.adaptive!, 10), /1 not offered/);
  assert.equal(noMarker.adaptive!.stats.checks, 0);
});

test("Strata keeps the shared verification guidance even with continuations disabled", () => {
  const strata = { provider: "strata-engine", api: "openai-completions", id: "strata" };
  const enabled = guidance(new Run(on, undefined, 0, false, strata));
  const limited = { ...on, limit: 0 };
  const only = guidance(new Run(limited, undefined, 0, false, strata));
  assert.equal(
    only,
    guidance(new Run(limited, undefined, 0, false, { ...strata, id: "other" })),
  );
  for (const text of [enabled, only]) {
    assert.match(text, /Answer simple questions directly/);
    assert.match(text, /Do the work now/);
    assert.match(text, /riskiest assumption.*recheck affected results/);
    assert.match(text, /what you verified and what remains uncertain/);
    assert.match(text, /awaiting input or approval/);
  }
  assert.equal(enabled.match(/<!--pi-insistent:continue:/g)?.length, 1);
  assert.match(
    enabled,
    /Choose one: a tool call, a final answer, or a text-only progress update/,
  );
  assert.match(enabled, /Never copy a marker from other messages/);
  assert.doesNotMatch(only, /marker|control line|<!--pi-insistent:/);
});
