import type { Policy } from "./codex.ts";
import { budgetSeconds, PORTABLE_SECONDS } from "./run.ts";
import { DEFAULTS, type Settings } from "./settings.ts";

function duration(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

const fallback = duration(PORTABLE_SECONDS);

export function budgetLabel(settings: Settings, policy?: Policy): string {
  if (settings.minutes !== undefined) return `${settings.minutes} min (fixed)`;
  if (settings.mode === "off") return `default (catalog or ${fallback})`;
  const window = duration(budgetSeconds(settings, policy));
  const refresh = policy?.budget?.refresh;
  if (refresh) return `${window} (catalog, refresh after ${duration(refresh)})`;
  return `${window} (${policy?.budget ? "catalog" : "default"})`;
}

export function explainLimit(limit: number): string {
  return [
    `Limit: ${limit} automatic continuation${limit === 1 ? "" : "s"} per prompt or delegation (default: ${DEFAULTS.limit}).`,
    "Only replies marked unfinished can trigger another request. Normal tool calls do not count.",
    "Lower the limit to reduce extra requests. Raise it if useful work stops at the limit.",
    "Use /insistent limit 5 for up to 5 extra requests, or /insistent limit 0 for guidance only. Range: 0–20.",
  ].join("\n");
}

export function explainBudget(label: string): string {
  return [
    `Budget: ${label}. The clock starts with each prompt or delegation. This is not a token or spending cap.`,
    "Use /insistent budget 15 to allow automatic continuations only during the first 15 minutes. Range: 1–1440 minutes, no refresh.",
    "Work already in progress can finish. Reaching the continuation limit first also stops new continuations.",
    `Use /insistent budget default for the model's catalog window when available, otherwise ${fallback}.`,
  ].join("\n");
}
