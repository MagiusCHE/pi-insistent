export type Mode = "off" | "adaptive" | "codex";
export interface Settings {
  mode: Mode;
  limit: number;
  minutes?: number;
}

export const DEFAULTS: Settings = { mode: "off", limit: 3 };
export const STATE = "pi-insistent:settings";
export const COMMANDS = {
  on: "Enable portable adaptive persistence",
  adaptive: "Use portable guidance without reading the Codex catalog",
  codex: "Use local Codex guidance when compatible, otherwise adaptive",
  off: "Stop adding guidance and continuations",
  status: "Show mode, budget and extra requests",
  limit: "Set maximum extra requests per prompt (0–20)",
  budget: "Set a time cap in minutes (1–1440) or restore default",
};
export const USAGE =
  "Usage: /insistent [on|adaptive|codex|off|status|limit 0–20|budget 1–1440|budget default]";

export function isMode(value: unknown): value is Mode {
  return value === "off" || value === "adaptive" || value === "codex";
}

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
  );
}

// Only restore values we would accept on the command line, never prompt text or paths.
export function restore(
  branch: readonly { type: string; customType?: string; data?: unknown }[],
): Settings {
  const saved = branch.findLast(
    (e) => e.type === "custom" && e.customType === STATE,
  )?.data;
  if (!saved || typeof saved !== "object") return DEFAULTS;
  const { mode, limit, minutes } = saved as Partial<Settings>;
  if (
    !isMode(mode) ||
    !integer(limit, 0, 20) ||
    (minutes !== undefined && !integer(minutes, 1, 1440))
  )
    return DEFAULTS;
  return { mode, limit, minutes };
}

export function change(current: Settings, args: string): Settings | undefined {
  const command = args.trim().toLowerCase();
  if (!command) return { ...current, mode: current.mode === "off" ? "adaptive" : "off" };
  if (command === "on")
    return current.mode === "off" ? { ...current, mode: "adaptive" } : current;
  if (isMode(command)) return { ...current, mode: command };
  if (command === "budget default") return { mode: current.mode, limit: current.limit };
  const match = /^(limit|budget)\s+(\d{1,4})$/.exec(command);
  if (!match) return;
  const value = Number(match[2]);
  if (match[1] === "limit" && integer(value, 0, 20)) return { ...current, limit: value };
  if (match[1] === "budget" && integer(value, 1, 1440))
    return { ...current, minutes: value };
}
