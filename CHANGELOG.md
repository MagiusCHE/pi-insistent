# Changelog

## [Unreleased]

## [0.2.3] - 2026-12-18

- Tie Adaptive compaction reminders to the summary in the request. Keep them through unrelated system updates on retry and retire them when another extension replaces the summary, even at the same timestamp.
- Prevent a marker-based restart when Strata returns a standalone tool call as text without a warning. Keep native signals and normal tool handling unchanged.
- Match each Adaptive continuation to the cleaned assistant reply and its request attempt. Reject changed identities and conflicting Responses events. Read text phases only on adapters with Pi's Responses signature format.
- Count observed Adaptive resume contexts in the footer and status. Show proposals, reserved slots, replies and unconfirmed or unobserved follow-ups separately, including when a later handler vetoes a restart.
- Isolate successive delegations from stale event handlers. Break down malformed markers and report Strata tool warnings on Chat Completions and Responses without storing response text or rejected arguments. A matching warning blocks a marker-based restart.
- Keep Adaptive checkpoints stable across retries after compaction. Preserve the existing Codex Persistent and catalog guidance-only paths.
- Recognize summaries committed at `turn_end` during an Adaptive task even when Pi skips the compaction notification or records session metadata afterwards. Ignore duplicate notifications for the same entry.
- Prevent duplicate Adaptive reminders when another extension inserts a system update after a tool result. Preserve tool changes and prompt sections when removing reminders after compaction or expiry, including during retries.

## [0.2.2] - 2026-12-16

- Accept one to three plain progress lines before the current adaptive marker. Check each line for ambiguous formatting and compare the entire normalized update to prevent repeated continuations.
- Remove leading blank lines along with an otherwise valid marker without authorizing another turn.
- Show how many replies were checked and distinguish absent, mismatched and malformed markers in `/insistent status` without logging their contents. Keep acceptance rates based on the current task's marker only.
- Add offline Strata probes for consecutive delegations, including a tool call followed by a separate text-only task and a previous task's marker. Neither Codex strategy changes.

## [0.2.1] - 2026-12-16

- Accept blank lines between a single adaptive progress line and its task marker, including the spacing emitted by Strata chat. Reject tab-indented records even when spaces precede the tab. Remove an unambiguous marker after a leading blank line without restarting the task.
- Show the remaining allowance in adaptive continuation reminders without changing earlier requests or storing counts in session history. Neither Codex strategy changes.

## [0.2.0] - 2026-12-16

- Tailor adaptive verification guidance for Responses, Chat Completions, Strata chat and other Pi adapters. Honor a matching `response.completed` event's `end_turn` on `openai-responses` without rewriting Pi history or changing reasoning effort.
- Clean valid adaptive markers even alongside tool calls or incomplete replies, without restarting those turns. Tolerate a single trailing `</think>` on Chat Completions. Keep the existing continuation limit, deadline and repetition guard.
- Show a UTC deadline and replay adaptive checkpoints at tool boundaries. Keep live reminder text out of new adaptive scheduling entries and suppress stale reminders on later adaptive tasks.
- Show per-task adaptive diagnostics in `/insistent status`, including rejection reasons and continuations by signal. No prompt or reply text is logged.
- Add offline provider probes with `pnpm test:probes`, including separate regressions for Codex Persistent and catalog guidance only. Neither Codex strategy uses the new adaptive profiles or marker handling.

## [0.1.2] - 2026-12-16

- Let adaptive models without native turn signals (including `openai-completions`) request another turn with a task-specific progress marker. Remove the marker before saving the reply and apply the existing limits, deadline and repetition guard. Neither Codex strategy uses the marker.

## [0.1.1] - 2026-12-15

- Apply the receiving branch's Insistent settings to tasks sent via `send_to_session` while idle. Show delegations in `/insistent status` and keep the original message in Pi history.
- Skip labelled reports such as `status:`, `done:` and `blocked:`, hidden messages and unrelated custom triggers. Steering and follow-ups disarm the previous task without resetting its budget.

## [0.1.0] - 2026-12-15

- Use `/insistent on` or `--insistent on` to select guidance automatically for each prompt. Restore previous `codex` and `adaptive` branch settings as `on` without resetting saved limits or budgets.
- Explain the current continuation count limit and time window with `/insistent limit` and `/insistent budget` without changing settings.
- Request Codex Persistent effort (`disabled` on the wire) only for compatible catalog entries that advertise it. Cover both request and in-conversation effort, without changing Pi's thinking selection.
- Show the detected strategy and prepared request count. Use Codex's tagged guidance, UTC reminders and response-level `end_turn` signal on the Persistent path; retain adaptive checkpoints elsewhere.
- Resume explicitly unfinished responses with a default limit of 10 automatic continuations per prompt. Respect cancellation, steering and other extensions.
- Support local Codex model instructions and rolling deadlines on compatible requests, with a portable fallback.
