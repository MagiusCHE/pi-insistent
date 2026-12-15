# pi-insistent

**Adaptive Persistence for AI Agent**

A [Pi](https://pi.dev) extension for tasks that need follow-through. It reminds the agent to check its work, and can let Pi continue when the model explicitly marks a response as unfinished. A normal final answer ends the task.

Pi Insistent is **off by default**. It does not replace your provider, raise the reasoning effort, grant permissions, or register `/persistent`. This is a Pi extension, not the native Codex Persistent runtime.

## Try it

From the project directory, with Pi 1.10 and Node.js 22.19 or newer:

```sh
pi -e .
```

In Pi:

```text
/insistent on
/insistent budget 15
/insistent limit 2
```

Now send a normal prompt, for example: “Fix the failing parser test, check the edge cases and show what you ran.” Use `/insistent status` to see the current settings and the active or last prompt's continuation count. `/insistent off` switches the extension off. **Esc** aborts the actual Pi run.

For a single invocation without changing your installation:

```sh
pi -e . --insistent adaptive -p "Review the current diff and verify the reported regression."
```

After publication, install with `pi install npm:@magiusche/pi-insistent` and update with `pi update --extensions`.

## Commands

| Command                     | Effect                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| `/insistent`                | Toggle between off and adaptive. Toggling off also exits Codex mode.                                |
| `/insistent on`             | Enable adaptive mode if off. Leave an already active mode unchanged.                                |
| `/insistent adaptive`       | Use portable Pi guidance only, with no catalog access.                                              |
| `/insistent codex`          | Opt into local Codex model guidance on compatible requests. Fall back to adaptive when unavailable. |
| `/insistent limit N`        | Allow 0–20 automatic continuations per prompt. Default: **3**. Use **0** for guidance only.         |
| `/insistent budget N`       | Set a fixed time window in minutes (1–1440). No automatic refresh.                                  |
| `/insistent budget default` | Restore the adaptive 30-minute window or the model's catalog budget.                                |
| `/insistent status`         | Show the mode, limits and current or last activity.                                                 |
| `/insistent off`            | Disarm immediately, including while streaming. It cannot retract a request already sent.            |

Settings changed with the command are saved as a Pi custom entry on the **current session branch**, not in a global settings file. `/tree`, resume and reload restore that branch's settings, not an unfinished job. The startup flag `--insistent adaptive`, `--insistent codex` or `--insistent off` overrides the starting mode without itself writing a session entry. Change settings while idle; `status` and `off` are available during a run.

## What the extension does

1. **At a new user prompt**, it opens one time window and one continuation counter. It adds request-local guidance about the actual deliverable, verification and when to stop. Idle custom notifications don't start a job.
2. **During tool use**, it adapts the next request after `write` or `edit`, a tool failure, eight more tool results, or a successful compaction. It does not run a separate evaluator model. Pi retains control of tools, retry policy and compaction.
3. **Before Pi settles**, it looks at the final projected assistant response. A clean `stop` with Pi's `endTurn: false` (Codex `end_turn: false`), or exclusively `commentary` text signatures without an explicit end, can request one more turn. Final answers, `endTurn: true`, errors, aborts, truncation and tool calls are not restarted. Plain text such as “I will check” is **not** a signal. Providers without these metadata get the guidance and checkpoints, not speculative follow-ups.
4. **On continuation**, Pi appends a hidden, extension-authored `pi-insistent:continue` message and schedules the next request through `agent_before_settle`. Pi stores that reminder in the session and projects it as user-role context, not a human command or an approval. New user steering, a queued follow-up, a model change or failed compaction disarms the old task. Existing continuation proposals take precedence. Repeating the same update without a successful intervening tool result stops the loop.

Extra requests may consume time, tokens and quota. The limits govern **only continuations requested by Pi Insistent**. They never kill an in-flight call or stop Pi's ordinary tool loop. No timers run in the background. The extension cannot guarantee correctness or enforce permissions; keep your normal safeguards enabled.

## Optional Codex guidance

`/insistent codex` looks for the exact model slug in `$CODEX_HOME/models_cache.json` (default: `~/.codex/models_cache.json`). It requires Pi's `openai-codex` provider, the `openai-codex-responses` API and the standard ChatGPT backend URL. Only use this option with a trusted local catalog and provider stack.

When available, the adapter adds `model_messages.persistent_instructions` as developer input on the outgoing request. An optional `persistent_turn_budget` provides the instructions, deadline template, window and refresh interval. For example, a 24-hour window with a 12-hour refresh is renewed only on an already scheduled request before expiry. The continuation count never refreshes. An explicit local budget replaces the catalog's time instructions and disables renewal.

No catalog is shipped or downloaded. The extension reads no Codex credentials and does not persist the catalog text in Pi history. Other extensions inspecting outbound payloads can see that text. Missing or malformed data, incompatible models and unexpected request shapes leave the portable guidance in place. Avoid running another persistence controller at the same time: distinct command names do not prevent competing policies.

## Development and release

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm format:check
```

The tests use Node's test runner, in-memory Pi sessions, a simulated model transport and temporary directories under `.pi/`. No provider account is required. Pi loads TypeScript directly from `index.ts`.

Add English notes to `CHANGELOG.md` under `[Unreleased]`. `pnpm release -- --version X.Y.Z` updates the version, moves the notes, runs typechecking and tests, then creates a hashed npm tarball and `dist/release-manifest.json`. **Preparation never publishes.**

After committing the prepared release, `direnv exec . pnpm release -- --publish` requires a clean working tree, rebuilds and verifies the npm artifact, then pushes the matching Git tag and creates or verifies the GitHub release. Use `--publish-only` only to retry a verified build of the same commit. The npm package contains `index.ts`, `src/`, the manifest, README, changelog and MIT license, not development tooling or session data.
