# pi-insistent

**Adaptive Persistence for AI Agent**

A [Pi](https://pi.dev) extension for tasks that need follow-through. It reminds the agent to check its work, and can let Pi continue when the model explicitly marks a response as unfinished. A normal final answer ends the task.

Pi Insistent is **off by default**. Use `/insistent on` once. At each new prompt, it automatically uses local Codex guidance when the selected model supports it and portable guidance otherwise. Switching models needs no extra command.

**On supported Codex models, enabling Insistent changes the reasoning effort sent to the provider.** It does not change Pi's selected thinking level, replace your provider, grant permissions, or register `/persistent`. This is a Pi extension, not the Codex runtime.

## Install and enable

With Pi 1.10 and Node.js 22.19 or newer:

```sh
pi install npm:@magiusche/pi-insistent
```

In a new Pi session:

```text
/insistent on
```

Now send a normal prompt, for example: “Fix the failing parser test, check the edge cases and show what you ran.” Use `/insistent status` to see the current settings and the active or last prompt's continuation count. `/insistent off` switches the extension off. **Esc** aborts the actual Pi run.

Use `pi update --extensions` to update installed packages. To try a local checkout without installing it, run `pi -e .` from the project directory, or enable it for a single invocation:

```sh
pi -e . --insistent on -p "Review the current diff and verify the reported regression."
```

## Commands

| Command                     | Effect                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `/insistent`                | Toggle persistence on or off.                                                                        |
| `/insistent on`             | Enable automatic selection for the current branch.                                                   |
| `/insistent limit [N]`      | Show the current count limit and help, or set it to 0–20 extra requests per prompt. Default: **10**. |
| `/insistent budget [N]`     | Show the current time window and help, or set it to 1–1440 minutes without refresh.                  |
| `/insistent budget default` | Restore the adaptive 30-minute window or the model's catalog budget.                                 |
| `/insistent status`         | Show the detected strategy (`codex` or `adaptive`), budget, limit and current or last activity.      |
| `/insistent off`            | Disarm immediately, including while streaming. It cannot retract a request already sent.             |

Settings changed with the command are saved as a Pi custom entry on the **current session branch**, not in a global settings file. `/tree`, resume and reload restore that branch's settings, not an unfinished job. `--insistent on` or `--insistent off` overrides the starting state without itself writing a session entry. Change settings while idle. During a run you can still use `status`, `off`, `limit` and `budget` without a value.

**Upgrading:** Let any running task finish before using `/reload`. Branches saved with `codex` or `adaptive` restore as `on`, with their saved limit and time budget intact. These names are now status labels, not commands.

## Delegating work between Pi sessions

Run `/insistent on` in the **receiving session**. The sender can leave Insistent off. When `send_to_session` starts a turn in an idle receiver, a visible, nonempty `session-message` string gets the receiver's strategy, budget and continuation limit. Send the assignment normally, for example `Check the parser and report back.` No prefix is required. `/insistent status` shows `Delegation` while active and `Last delegation` afterwards.

The transport has no task/report flag. **Unlabelled messages count as tasks**, so start informational replies with `status:`, `done:` or `blocked:`. Insistent also recognizes `progress:`, `update:`, `result:`, `error:`, `found:`, `ack:` and `ok:` (case-insensitive, also as standalone labels). Pi can still deliver and answer those messages normally, but Insistent adds no guidance or continuations. These labels do not affect direct user prompts.

A delegation stays a custom message, not user approval. Insistent never sends a reply on its own. A user or session message delivered as steering or a follow-up during a run disarms the previous task without starting a new window. Send independent assignments when the receiver is idle.

## Choosing a limit and a budget

You only need `/insistent on`. The other settings are optional. Type `/insistent limit` or `/insistent budget` without a value to see the current setting and examples without changing it.

- **Limit = how many times.** Insistent reserves one slot when it proposes a continuation. A later veto can leave that slot used even if Pi never resumes. The initial request and normal tool calls are free of this limit. Set `/insistent limit 0` to keep reminders without automatic restarts.
- **Budget = how long.** The clock starts with each new user prompt or delegation, not the first continuation. It is not a token or spending cap. Use `/insistent budget default` for the model's catalog window and refresh rules when available, otherwise 30 minutes. Setting a number selects a fixed window and disables refresh.

For example, `/insistent limit 3` and `/insistent budget 15` allow up to three automatic continuations in the first 15 minutes. If the third continuation starts at minute 14, the response can finish after minute 15. A normal final answer stops immediately, even when both allowances remain.

**When should you change them?** Lower `limit` to reduce extra requests, or set a fixed `budget` if you only want them early in the task. If useful work stops too soon, check `/insistent status` before increasing either setting. A higher `limit` won't help if the time window expired, and a longer `budget` won't help if the count ran out.

## What the extension does

1. **At a new user prompt or eligible delegation**, it opens one time window and one continuation counter. It adds request-local guidance about the actual deliverable, verification and when to stop. Other custom notifications don't start a job.
2. **During tool use**, portable guidance reacts to `write` or `edit`, a tool failure, eight more tool results, or a successful compaction. On requests using Codex Persistent effort, the model's own instructions and clock replace those reminders. There is no separate evaluator model. Pi retains control of tools, retry policy and compaction.
3. **Before Pi settles**, only a clean `stop` is eligible. With Persistent effort, the response-level `end_turn: false` is decisive, even when a text item says `final_answer`. Without Persistent effort, Insistent recognizes `end_turn: false` or exclusively `commentary` text signatures unless the reply is explicitly final. Adaptive runs can also use the progress marker below. `endTurn: true`, errors, aborts, truncation and tool calls are not restarted. Plain text such as “I will check” is **not** a signal.
4. **At `agent_before_settle`**, Insistent can propose a continuation with a hidden, extension-authored `pi-insistent:continue` message. Pi can store that entry even if a later handler vetoes the proposal. Insistent removes it from Persistent requests. Adaptive stores only a neutral separator and adds the reminder to the matching outgoing context. Pi renders custom messages in the user role. They confer no approval. New user steering, a queued follow-up, a model change or failed compaction disarms the old task. Existing continuation proposals take precedence. Repeating the same update without a successful intervening tool result stops automatic restarts.

Extra requests may consume time, tokens and quota. The limits govern **only continuations requested by Pi Insistent**. They never cancel an in-flight call or stop Pi's ordinary tool loop. Even at `limit 0`, a model can request another read or write. Keep access controls and approval checks in place for sensitive tools. No timers run in the background.

## Adaptive continuations

**Adaptive runs only when neither Codex strategy was selected.** The profile adjusts the guidance and identifies available transport signals. Pi keeps its selected model, tools, permissions and reasoning effort. The guidance asks the agent to check each requested outcome against evidence, address gaps within scope and report anything it could not verify.

- **Responses:** Adaptive reads Pi's v1 text phases on the OpenAI, Azure OpenAI and Codex Responses adapters. A final flag or trusted `final_answer` phase vetoes a continuation. On `openai-responses`, a completed stream can also supply a boolean `end_turn` for the same attempt, response ID, provider and model. Conflicting evidence blocks the continuation. Insistent leaves Pi's saved flags intact.
- **Chat Completions:** Pi's `openai-completions` adapter usually has neither signal. On Strata chat, Insistent checks the first nonempty stream ID against Pi's reply.
- **Portable:** Other adapters use general verification guidance. All adaptive profiles can use the fallback below if no native signal is present.

For `strata-engine/strata` on `openai-completions` or `openai-responses`, a warning about rejected tool calls or unread tool markup blocks a marker-based restart. The warning must appear on the final Chat chunk or terminal Responses envelope and match the reply ID. Insistent counts affected replies once per warning type without inspecting rejected arguments or retrying the call. Pi still handles normal tool calls.

A Strata server can return a rejected call as plain text and omit the warning. A complete `<tool_call><function=…>…</function></tool_call>` block on its own lines in a progress update also blocks the marker. Insistent removes the valid marker, leaves the block untouched and reports `Strata tool block` separately from provider warnings. An inline mention of the syntax has no effect.

### Text fallback

If the model would otherwise stop at a progress update and can take another authorized step now, the guidance asks for one short sentence followed by the exact random marker issued for this task, on its own line. Insistent accepts **one to three nonblank lines of progress in a single text block** before that marker. Blank separators may contain spaces or tabs. Content and marker lines may start with up to three spaces, but not a tab. Chat Completions also tolerates a single trailing `</think>` on the marker line or the next line.

Insistent removes a valid control line before Pi saves the reply. Repetition detection uses the **whole update**, ignoring blank separators, line-ending differences and padding around each line. If an otherwise valid record starts with blank lines, Insistent removes them and the marker but rejects the request as `format`. It leaves bare or stale markers, block quotes, fenced or indented code, headings, labels ending in a colon, extra text after the marker and ambiguous multi-block replies untouched. The raw text may still be visible while streaming.

Cleanup and continuation are separate. A valid marker alongside a tool call is removed, but Pi handles the tool normally and Insistent spends no continuation. Tool arguments and thinking blocks are never rewritten. Use `/insistent limit 0` to keep guidance without offering a marker.

At settlement, the last assistant reply must still match the response seen at `message_end` after cleanup. An identical copy is fine. Changing its text, signatures, timestamp, provider, API, selected or reported model, stop reason, tool presence or final flag invalidates the signal. If the reply had an ID, that ID must still match. Adapters that supply no ID can still use the marker.

The model is instructed not to signal when complete, blocked or awaiting input or approval. **An unmarked `stop` without native evidence ends the task**, even if work remains. The extension does not guess intent from prose or run an independent review.

### Time and context

The adaptive window has a fixed UTC deadline. It does not renew. Checkpoints and continuations carry a clock reading. Each outgoing continuation reminder also shows how many automatic continuations remain after that turn, including zero. The number stays with its original reminder during replay and is never saved in Pi history. Adapters supporting mid-conversation system messages can also get a clock update at a tool boundary after a minute. A warning appears in the final 10% of the window. None of these readings starts a request.

Checkpoints follow the last tool result of a batch. On adapters that flatten system messages they are labelled, request-only custom messages. Insistent replays notes at their original positions within the task so ordinary tool turns can reuse the same request prefix. Provider cache hits depend on the adapter and server.

Compaction clears earlier checkpoints and keeps the current deadline and continuation allowance. If another extension saves a summary at `turn_end` without a `session_compact` notification, Adaptive matches the outgoing summary to the one saved on the active branch. Session metadata such as a label or usage record can follow the summary. Any intervening message, even a custom message hidden from the UI, stops this lookup. A late notification for the same entry adds no second reminder.

If you write a compaction extension, keep the recent tool calls and their results together when the next step depends on them. In Pi 1.10, a `turn_end` compaction draft with `firstKeptEntryId: null` drops all preceding entries from the outgoing context. Insistent cannot recover a single-use result omitted from both the summary and the retained history.

On a retry, Adaptive checks the summary's timestamp, token count and a temporary fingerprint of its text. If the summary changes, disappears or becomes ambiguous, Adaptive drops its reminder and keeps checkpoints from later tool batches. A system update alone preserves the reminder. When the request retains a tool result, Adaptive also checks the call ID so that two calls with the same timestamp stay distinct.

Adaptive saves neither the fingerprint nor a copy of the summary in the session. The check covers the context Pi passes to Insistent. If another extension rewrites summaries in `context_with_system`, load it before Insistent so the check sees its changes.

Exhausting the limit removes the marker instructions. If the window expires during a retry, Insistent drops its earlier checkpoints even when Pi reuses the context from before compaction. Tool changes and prompt sections attached by other extensions stay in place. A new adaptive task drops old reminders, keeping a neutral separator between adjacent assistant messages when needed.

### Reading `/insistent status`

For an active or completed adaptive task, **`N/limit` counts observed resume contexts**. For example, `0/10` with `Reserved: 1/10` means that Insistent proposed a continuation and has yet to see a matching context. None of these counters confirms HTTP delivery.

| Counter                 | What Pi Insistent saw                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `Proposed` / `Reserved` | A proposal at settlement used one slot. The signal breakdown counts proposals.                                                   |
| `resume observed`       | A new Pi cycle and a context ending in this task's neutral separator after the same reply. Retries count once.                   |
| `reply observed`        | A subsequent assistant message for that resume, excluding errors and aborts. This says nothing about whether the task succeeded. |
| `unconfirmed`           | Work followed, but the context could not be tied to the proposal.                                                                |
| `not observed`          | The run closed with a proposal still pending. The cause may be unknown.                                                          |

If the last custom message was ineligible, status reports that no run started. Steering and follow-ups have their own stop reason.

`offered` counts requests containing the marker instructions. `detected` counts replies containing this task's exact marker in visible text. The acceptance percentage is `accepted / (accepted + rejected)` when there are decisions. For example, one marker alongside a tool and one accepted text-only update give 50%. This measures marker handling, not model quality. Rejections include a reason.

`accepted` records the decision to propose a marker-based restart, even if a later handler vetoes it. `Marker checks` counts replies inspected after the first offer, including final answers. `not offered` counts replies to contexts without marker instructions, such as a run with `limit 0`. Use the other counters to investigate a missed continuation.

- `absent` means there was no recognizable control prefix in visible text. This is normal for final answers.
- `mismatched` means a well-formed marker differed from the current task's marker. Its source is unknown.
- `malformed` covers broken syntax and invalid records. The breakdown identifies issues such as indentation, line count, Markdown, multiple text blocks and extra suffixes. An exact marker in an invalid record also counts as `detected` and `rejected`.
- `Signals` shows native vetoes, tool calls, replaced responses and uncorrelated stream evidence.

These diagnostics stay in memory, contain no prompt, reply or marker text and reset on reload or branch change.

## Automatic Codex detection

When enabled, Pi Insistent checks the local model catalog only for Pi's `openai-codex` provider, the `openai-codex-responses` API and the standard ChatGPT backend URL. It looks for the exact model slug in `$CODEX_HOME/models_cache.json` (default: `~/.codex/models_cache.json`). Enable it only with a trusted local catalog and provider stack.

`/insistent status` previews the next prompt while idle. During a task, the footer distinguishes three cases:

- **`codex · persistent`**: the exact catalog entry has non-empty `model_messages.persistent_instructions` and lists `persistent` in `supported_reasoning_levels`. The extension has prepared a matching payload with Persistent effort.
- **`codex · guidance only`**: the entry supplies instructions but does not advertise that effort. Pi's effort is preserved.
- **`adaptive`**: no eligible catalog guidance. Only the portable policy runs.

The adapter follows [Codex 0.177.4's mapping](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36-L38): `persistent` is encoded as `disabled` in `reasoning.effort` and active `configuration_update` items. This is not Pi's `off` level. Pi may still show and record `max` because it records its own selection before the payload hook. Changes apply to outgoing requests only. `/insistent off` leaves subsequent requests to Pi.

The adapter sends the model instructions in `<persistent_mode>` and optional `persistent_turn_budget` guidance in `<developer_instructions>` with a UTC deadline. Persistent requests get timestamped clock reminders. For example, a 24-hour window with a 12-hour refresh is renewed only on an already scheduled request before expiry. The continuation count never refreshes. An explicit local budget replaces the catalog's time instructions and disables renewal.

`requests prepared` counts payloads transformed by this extension, not network attempts, server acceptance or continuations. A run can use Persistent effort throughout with **0** continuations. Payload compatibility does not guarantee identical outputs or replicate Codex's tools, execution environment or backend behavior.

No catalog is shipped or downloaded. The extension reads no Codex credentials and does not persist the catalog text in Pi history. Other extensions inspecting outbound payloads can see that text. Unexpected request shapes are left untouched. Avoid running another persistence controller at the same time.

## Development and release

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm test:probes
pnpm format:check
```

Pi loads TypeScript directly from `index.ts`. The tests use Node's test runner, in-memory Pi sessions and temporary directories under `.pi/`. `pnpm test:probes` runs the provider scenarios from the full suite, including Pi's Codex, Responses and Chat Completions serializers and decoders with synthetic SSE data. No provider account or network is required. The Strata scenario simulates its output; it does not connect to a Strata server.

**Protocol vs. quality:** To evaluate a real model separately, compare fresh sessions with identical model, effort, tools, initial files and unmodified task prompt. Try Insistent off, on with `limit 0`, and on with the default limit. Record the deliverable's acceptance checks, failures, time and usage separately from the signal counts. A prompted two-step demonstration can test transport, but it does not show whether the model recognizes incomplete work on its own.

Add English notes to `CHANGELOG.md` under `[Unreleased]`. `pnpm release -- --version X.Y.Z` updates the version, moves the notes, runs typechecking and tests, then creates a hashed npm tarball and `dist/release-manifest.json`. **Preparation never publishes.**

After committing the prepared release, `direnv exec . pnpm release -- --publish` requires a clean working tree, rebuilds and verifies the npm artifact, then pushes the matching Git tag and creates or verifies the GitHub release. Use `--publish-only` only to retry a verified build of the same commit. The npm package contains `index.ts`, `src/`, the manifest, README, changelog and MIT license, not development tooling or session data.
