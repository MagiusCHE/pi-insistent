import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compatible, loadPolicy, PERSISTENT_EFFORT } from "./src/codex.ts";
import { CONTINUATION, Run } from "./src/run.ts";
import { budgetLabel, explainBudget, explainLimit } from "./src/status.ts";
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

export default function insistent(pi: ExtensionAPI) {
  let settings = DEFAULTS;
  let startupMode: Mode | undefined;
  let run: Run | undefined;
  let detach: (() => void)[] = [];
  let last = "";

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

  function footer(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const count = run ? ` · ${run.used}/${settings.limit}` : "";
    ctx.ui.setStatus(
      NAME,
      settings.mode === "off" ? undefined : `Insistent · ${mode()}${count}`,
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
    const current = run
      ? `${run.used}/${settings.limit} continuations · deadline ${new Date(run.deadline).toISOString()}`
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
    if (topic === "status")
      lines.push("For details: /insistent limit or /insistent budget");
    ctx.ui.notify(lines.filter(Boolean).join("\n"), "info");
  }

  function finish(ctx: ExtensionContext, reason: string) {
    if (!run) return;
    const count = run.codex ? ` · ${prepared(run)}` : "";
    last = `Last prompt: ${mode()} · ${run.used}/${settings.limit} continuations${count} · ${reason}`;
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
    last = "";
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
    if (event.messageType !== "user" || settings.mode === "off") return;
    const selected = settings;
    const policy = await loadPolicy(ctx.model);
    if (selected !== settings || ctx.signal?.aborted) return;
    run = new Run(selected, policy, Date.now());
    footer(ctx);

    // Attach the actionable boundary only while needed. Even a no-op handler
    // makes Pi construct a preview of the entire session on every settlement.
    detach = [
      pi.on("message_start", ({ message }, current) => {
        if (!run || message.role !== "user") return;
        if (run.userSeen) finish(current, "user steering or follow-up");
        else run.userSeen = true;
      }),
      pi.on("message_end", ({ message }) => {
        if (!run) return;
        if (message.role === "assistant") run.lastAssistant = message.timestamp;
        if (message.role === "toolResult")
          run.noteTool(message.toolName, message.isError);
      }),
      pi.on("session_compact", () => {
        if (run) run.compacted = true;
      }),
      pi.on("session_compact_failed", (_, current) =>
        finish(current, "compaction failed"),
      ),
      pi.on("model_select", (_, current) => finish(current, "model changed")),
      pi.on("context_with_system", ({ messages }, current) => {
        if (!run || current.signal?.aborted) return;
        const compat = current.model?.compat;
        const incremental =
          !!compat &&
          "supportsMidConvoSystemMessages" in compat &&
          compat.supportsMidConvoSystemMessages === true;
        return { messages: run.project(messages, incremental, Date.now()) };
      }),
      pi.on("agent_before_settle", (event, current) => {
        if (!run || current.signal?.aborted || current.hasPendingMessages()) return;
        const proposal = run.continuation(event, Date.now());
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
        finish(current, aborted ? "aborted" : "settled"),
      ),
    ];
    if (policy) {
      detach.push(
        pi.on("before_provider_request", ({ payload }, current) => {
          if (!run?.codex || current.signal?.aborted) return;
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
