import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { addPolicy, loadPolicy } from "./src/codex.ts";
import { CONTINUATION, PORTABLE_SECONDS, Run } from "./src/run.ts";
import {
  change,
  COMMANDS,
  DEFAULTS,
  isMode,
  restore,
  STATE,
  USAGE,
} from "./src/settings.ts";

const NAME = "pi-insistent";

export default function insistent(pi: ExtensionAPI) {
  let settings = DEFAULTS;
  let run: Run | undefined;
  let detach: (() => void)[] = [];
  let last = "";

  function mode() {
    if (run && settings.mode === "codex" && !run.policy) return "codex → adaptive";
    return settings.mode;
  }

  function footer(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const count = run ? ` · ${run.used}/${settings.limit}` : "";
    ctx.ui.setStatus(
      NAME,
      settings.mode === "off" ? undefined : `Insistent · ${mode()}${count}`,
    );
  }

  function status(ctx: ExtensionContext) {
    const budget =
      settings.minutes !== undefined
        ? `${settings.minutes} min`
        : settings.mode === "codex"
          ? "catalog or 30 min"
          : `${PORTABLE_SECONDS / 60} min`;
    const current = run
      ? `${run.used}/${settings.limit} continuations · deadline ${new Date(run.deadline).toISOString()}`
      : last;
    ctx.ui.notify(
      [`Pi Insistent: ${mode()} · budget ${budget} · limit ${settings.limit}`, current]
        .filter(Boolean)
        .join("\n"),
      "info",
    );
  }

  function finish(ctx: ExtensionContext, reason: string) {
    if (!run) return;
    last = `Last prompt: ${mode()} · ${run.used}/${settings.limit} continuations · ${reason}`;
    run = undefined;
    for (const unsubscribe of detach) unsubscribe();
    detach = [];
    footer(ctx);
  }

  pi.registerFlag("insistent", {
    type: "string",
    description: "Persistence for this invocation: adaptive, codex or off",
  });

  function restoreBranch(ctx: ExtensionContext) {
    finish(ctx, "branch changed");
    last = "";
    settings = restore(ctx.sessionManager.getBranch());
    const flag = pi.getFlag("insistent");
    if (flag !== undefined) {
      settings = { ...settings, mode: isMode(flag) ? flag : "off" };
      if (!isMode(flag) && ctx.hasUI)
        ctx.ui.notify("Usage: --insistent adaptive|codex|off", "warning");
    }
    footer(ctx);
  }

  pi.on("session_start", (_, ctx) => restoreBranch(ctx));
  pi.on("session_tree", (_, ctx) => restoreBranch(ctx));
  pi.on("session_shutdown", (_, ctx) => {
    finish(ctx, "session closed");
    if (ctx.hasUI) ctx.ui.setStatus(NAME, undefined);
  });

  pi.registerCommand("insistent", {
    description: "Adaptive persistence · on, off, adaptive, codex, status, limit, budget",
    getArgumentCompletions(prefix) {
      const items = Object.entries(COMMANDS)
        .filter(([name]) => name.startsWith(prefix))
        .map(([value, description]) => ({ value, label: value, description }));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      if (args.trim().toLowerCase() === "status") return status(ctx);
      const next = change(settings, args);
      if (!next) return ctx.ui.notify(USAGE, "warning");
      if (!ctx.isIdle() && next.mode !== "off") {
        return ctx.ui.notify(
          "Wait for the prompt to finish, or use /insistent off now.",
          "warning",
        );
      }
      if (next.mode === "off") finish(ctx, "disabled");
      settings = next;
      pi.appendEntry(STATE, settings);
      footer(ctx);
      status(ctx);
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    finish(ctx, "superseded");
    if (event.messageType !== "user" || settings.mode === "off") return;
    const selected = settings;
    const policy = selected.mode === "codex" ? await loadPolicy(ctx.model) : undefined;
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
          if (!run || current.signal?.aborted || Date.now() >= run.deadline) return;
          return addPolicy(
            payload,
            current.model,
            policy,
            run.deadline,
            selected.minutes !== undefined,
          );
        }),
      );
    }
  });
}
