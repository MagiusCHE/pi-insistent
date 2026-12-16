# Changelog

## [Unreleased]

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
