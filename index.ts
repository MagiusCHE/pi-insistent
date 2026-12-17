import type {
  BeforeAgentStartCustomEvent,
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { compatible, loadPolicy, PERSISTENT_EFFORT } from "./src/codex.ts";
import { CONTINUATION, Run } from "./src/run.ts";
import {
  adaptiveStatus,
  budgetLabel,
  explainBudget,
  explainLimit,
} from "./src/status.ts";
import {
  change,
  COMMANDS,
  DEFAULTS,
  type Mode,
  parseMode,
  restore,
  STATE,
  USAGE,
} from "./src/settings.ts";

const NAME = "pi-insistent";
const SESSION_MESSAGE = "session-message";
const REPORT =
  /^(?:status|progress|update|result|done|blocked|error|found|ack|ok)(?:\s*:|$)/i;

// These entries add no new message. A custom_message still reaches the model
// even with display set to false. A model change closes the run.
const SESSION_METADATA = new Set<SessionEntry["type"]>([
  "custom",
  "context_edit",
  "label",
  "session_info",
  "usage",
  "thinking_level_change",
]);

// Pi commits turn_end drafts without a session_compact notification. Match
// the saved summary on the active branch, stopping at any intervening message.
function committedCompaction(
  manager: ExtensionContext["sessionManager"],
  messages: ContextWithSystemEvent["messages"],
) {
  let entry = manager.getLeafEntry();
  while (entry?.parentId && SESSION_METADATA.has(entry.type))
    entry = manager.getEntry(entry.parentId);
  if (entry?.type !== "compaction") return;
  const summary = messages.findLast((m) => m.role === "compactionSummary");
  if (
    summary &&
    summary.timestamp === Date.parse(entry.timestamp) &&
    summary.tokensBefore === entry.tokensBefore &&
    summary.summary === entry.summary
  )
    return entry.id;
}

// send_to_session has no task/report field. Keep plain assignments working, but
// let senders mark informational replies without starting a persistence window.
function isDelegation(message: BeforeAgentStartCustomEvent["message"]) {
  if (
    message.customType !== SESSION_MESSAGE ||
    message.display !== true ||
    typeof message.content !== "string"
  )
    return false;
  // The optional reply address is neither an assignment nor proof of authority.
  const body = message.content.split("<sender_info>", 1)[0]?.trim();
  return !!body && !REPORT.test(body);
}

export default function insistent(pi: ExtensionAPI) {
  let settings = DEFAULTS;
  let startupMode: Mode | undefined;
  let run: Run | undefined;
  let generation = 0;
  let detach: (() => void)[] = [];
  let last = "";
  let lastAdaptive = "";
  let skipped = false;

  function mode() {
    if (!run) return settings.mode;
    if (!run.policy) return "adaptive";
    if (!run.codex?.requests) return "codex · pending";
    return run.policy.persistentEffort ? "codex · persistent" : "codex · guidance only";
  }

  function prepared(active: Run) {
    const n = active.codex?.requests ?? 0;
    return `${n} request${n === 1 ? "" : "s"} prepared`;
  }

  function count(active: Run) {
    return `${active.adaptive?.resumes.observed ?? active.used}/${active.settings.limit}`;
  }

  function footer(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const progress = run ? ` · ${count(run)}${run.adaptive ? " resumed" : ""}` : "";
    ctx.ui.setStatus(
      NAME,
      settings.mode === "off" ? undefined : `Insistent · ${mode()}${progress}`,
    );
  }

  async function status(ctx: ExtensionContext, topic?: "status" | "limit" | "budget") {
    if (!ctx.hasUI) return;
    if (topic === "limit") return ctx.ui.notify(explainLimit(settings.limit), "info");
    const selected = settings;
    const active = run;
    let policy = active?.policy;
    if (!active && selected.mode === "on" && compatible(ctx.model)) {
      policy = await loadPolicy(ctx.model);
    }
    if (selected !== settings || active !== run) return;
    const budget = budgetLabel(settings, policy);
    if (topic === "budget") return ctx.ui.notify(explainBudget(budget), "info");
    const label =
      settings.mode === "off" ? "off" : `on · ${policy ? "codex" : "adaptive"}`;
    const source = active?.delegated ? "Delegation · " : "";
    const deadline =
      active && !(topic === "status" && active.adaptive)
        ? ` · deadline ${new Date(active.deadline).toISOString()}`
        : "";
    const current = active
      ? `${source}${count(active)} continuations${deadline}`
      : skipped && !policy
        ? "Last trigger: no run (ineligible custom message)."
        : last;
    const effort = policy?.persistentEffort
      ? `Persistent effort (API: ${PERSISTENT_EFFORT}) · ${active ? prepared(active) : "next prompt"}`
      : policy
        ? "Catalog guidance only · Pi effort unchanged"
        : "";
    const lines = [
      `Pi Insistent: ${label} · budget ${budget} · limit ${settings.limit}`,
      effort,
      current,
    ];
    if (topic === "status") {
      if (!policy && !skipped)
        lines.push(
          active?.adaptive ? adaptiveStatus(active.adaptive, Date.now()) : lastAdaptive,
        );
      lines.push("For details: /insistent limit or /insistent budget");
    }
    ctx.ui.notify(lines.filter(Boolean).join("\n"), "info");
  }

  function finish(ctx: ExtensionContext, reason: string) {
    generation++;
    if (!run) return;
    run.adaptive?.rejectPending(reason);
    run.adaptive?.resumes.finish();
    lastAdaptive = run.adaptive ? adaptiveStatus(run.adaptive, Date.now()) : "";
    const requests = run.codex ? ` · ${prepared(run)}` : "";
    const source = run.delegated ? "delegation" : "prompt";
    last = `Last ${source}: ${mode()} · ${count(run)} continuations${requests} · ${reason}`;
    run = undefined;
    for (const unsubscribe of detach) unsubscribe();
    detach = [];
    footer(ctx);
  }

  pi.registerFlag("insistent", {
    type: "string",
    description: "Automatic persistence for this invocation: on or off",
  });

  function restoreBranch(ctx: ExtensionContext) {
    finish(ctx, "branch changed");
    last = lastAdaptive = "";
    skipped = false;
    settings = restore(ctx.sessionManager.getBranch());
    if (startupMode) settings = { ...settings, mode: startupMode };
    footer(ctx);
  }

  pi.on("session_start", ({ reason }, ctx) => {
    const flag = pi.getFlag("insistent");
    startupMode = parseMode(flag, reason === "reload");
    if (flag !== undefined && !startupMode) {
      startupMode = "off";
      if (ctx.hasUI) ctx.ui.notify("Usage: --insistent on|off", "warning");
    }
    restoreBranch(ctx);
  });
  pi.on("session_tree", (_, ctx) => restoreBranch(ctx));
  pi.on("session_shutdown", (_, ctx) => {
    finish(ctx, "session closed");
    if (ctx.hasUI) ctx.ui.setStatus(NAME, undefined);
  });

  pi.registerCommand("insistent", {
    description: "Automatic persistence · on, off, status, limit, budget",
    getArgumentCompletions(prefix) {
      const items = Object.entries(COMMANDS)
        .filter(([name]) => name.startsWith(prefix))
        .map(([value, description]) => ({ value, label: value, description }));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      const command = args.trim().toLowerCase();
      if (command === "status" || command === "limit" || command === "budget") {
        return status(ctx, command);
      }
      const next = change(settings, command);
      if (!next) return ctx.ui.notify(USAGE, "warning");
      const disabling = command === "off" || (!command && next.mode === "off");
      if (!ctx.isIdle() && !disabling) {
        return ctx.ui.notify(
          "Wait for the prompt to finish, or use /insistent off now.",
          "warning",
        );
      }
      if (next.mode === "off") finish(ctx, "disabled");
      settings = next;
      pi.appendEntry(STATE, settings);
      footer(ctx);
      await status(ctx);
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    finish(ctx, "superseded");
    if (settings.mode === "off") return;
    const delegated = event.messageType === "custom" && isDelegation(event.message);
    skipped = event.messageType !== "user" && !delegated;
    if (skipped) return;
    const selected = settings;
    const starting = generation;
    const model = ctx.model;
    const policy = await loadPolicy(model);
    if (starting !== generation || selected !== settings || ctx.signal?.aborted) return;
    const active = new Run(selected, policy, Date.now(), delegated, model);
    run = active;
    // Pi snapshots handlers before dispatch. Unsubscribing cannot invalidate
    // a callback already in that snapshot, so also check its owning run.
    function close(current: ExtensionContext, reason: string) {
      if (run === active) finish(current, reason);
    }
    let initialRole: "user" | "custom" | undefined = event.messageType;
    // Pi can report a different ID than the committed entry when summaries
    // repeat. Either ID may recur before the next request.
    const compactions = active.adaptive ? new Set<string>() : undefined;
    function noteCompaction(id: string) {
      if (run !== active || compactions?.has(id)) return;
      compactions?.add(id);
      run.compacted = true;
    }
    footer(ctx);

    // Attach the actionable boundary only while needed. Even a no-op handler
    // makes Pi construct a preview of the entire session on every settlement.
    detach = [
      pi.on("message_start", ({ message }, current) => {
        const fromSession =
          message.role === "custom" && message.customType === SESSION_MESSAGE;
        if (run !== active || (message.role !== "user" && !fromSession)) return;
        // The first user message after a delegation is already steering.
        if (message.role !== initialRole) finish(current, "steering or follow-up");
        initialRole = undefined;
      }),
      pi.on("message_end", ({ message }) => {
        if (run !== active) return;
        if (message.role === "assistant") return run.noteAssistant(message);
        if (message.role === "toolResult")
          run.noteTool(message.toolName, message.isError);
      }),
      pi.on("session_compact", ({ compactionEntry }) =>
        noteCompaction(compactionEntry.id),
      ),
      pi.on("session_compact_failed", (_, current) =>
        close(current, "compaction failed"),
      ),
      pi.on("model_select", (_, current) => close(current, "model changed")),
      pi.on("context_with_system", ({ messages }, current) => {
        if (run !== active || current.signal?.aborted) return;
        // Pi 1.10 may notify with an earlier entry that has the same summary.
        // Resolve the current ID even if the notification already arrived.
        if (run.adaptive && run.lastAssistant !== undefined) {
          const id = committedCompaction(current.sessionManager, messages);
          if (id) noteCompaction(id);
        }
        const compat = current.model?.compat;
        const incremental =
          !!compat &&
          "supportsMidConvoSystemMessages" in compat &&
          compat.supportsMidConvoSystemMessages === true;
        const observed = run.adaptive?.resumes.observed;
        const projected = run.project(messages, incremental, Date.now());
        if (observed !== run.adaptive?.resumes.observed) footer(current);
        return { messages: projected };
      }),
      pi.on("agent_before_settle", (event, current) => {
        if (run !== active || current.signal?.aborted) return;
        if (current.hasPendingMessages()) {
          run.adaptive?.rejectPending("pending messages");
          return;
        }
        const proposal = run.continuation(
          event,
          Date.now(),
          run.adaptive ? current.sessionManager.getLeafId() : null,
        );
        if (!proposal) return;
        if (proposal.stopped !== undefined) {
          if (current.hasUI)
            current.ui.notify(`Pi Insistent: ${proposal.stopped}.`, "warning");
          finish(current, proposal.stopped);
          return;
        }
        footer(current);
        // A bare continuation after an assistant message isn't runnable in Pi.
        // Use the boundary's custom message, never impersonate a human prompt.
        return {
          continue: true,
          entries: [
            ...event.entries,
            {
              type: "custom_message",
              customType: CONTINUATION,
              content: proposal.content,
              display: false,
            },
          ],
        };
      }),
      pi.on("agent_settled", ({ aborted }, current) =>
        close(current, aborted ? "aborted" : "settled"),
      ),
    ];
    if (run.adaptive) {
      const { resumes } = run.adaptive;
      detach.push(
        pi.on("agent_start", (_, current) => {
          if (run === active) resumes.startCycle(current.sessionManager.getLeafEntry());
        }),
      );
    }
    if (
      run.adaptive &&
      model &&
      (model.api === "openai-responses" || run.adaptive.strataDiagnostics)
    ) {
      const target = model;
      const adaptive = run.adaptive;
      detach.push(
        pi.on("after_provider_response", () => {
          if (run === active) adaptive.startAttempt();
        }),
        pi.on("provider_stream_event", (event) => {
          if (
            run === active &&
            event.api === target.api &&
            event.model === target.id &&
            event.provider === target.provider
          )
            adaptive.noteStream(event);
        }),
      );
    }
    if (policy) {
      detach.push(
        pi.on("before_provider_request", ({ payload }, current) => {
          if (run !== active || !run.codex || current.signal?.aborted) return;
          const projected = run.codex.project(
            payload,
            current.model,
            policy,
            run.deadline,
            selected.minutes !== undefined,
            Date.now(),
          );
          if (projected && run.codex.requests === 1) footer(current);
          return projected;
        }),
      );
    }
  });
}
