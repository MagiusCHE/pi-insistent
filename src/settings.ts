export type Mode = "off" | "on";
export interface Settings {
  mode: Mode;
  limit: number;
  minutes?: number;
}

export const DEFAULTS: Settings = { mode: "off", limit: 10 };
export const STATE = "pi-insistent:settings";
export const COMMANDS = {
  on: "Enable persistence, including Persistent effort on supported Codex models",
  off: "Stop adding guidance and continuations",
  status: "Show detected strategy, budget and extra requests",
  limit: "Automatic continuations per prompt (0–20). Omit the number for help.",
  budget: "Time window in minutes (1–1440 or default). Omit the value for help.",
};
export const USAGE =
  "Usage: /insistent [on|off|status|limit [0–20]|budget [1–1440|default]]\nUse /insistent limit or /insistent budget for help.";

// Old branches and Pi's in-memory flags on reload can still contain strategy names.
export function parseMode(value: unknown, allowLegacy = false): Mode | undefined {
  if (value === "on" || value === "off") return value;
  if (allowLegacy && (value === "codex" || value === "adaptive")) return "on";
}

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
  );
}

// Only restore validated settings, never prompt text or paths.
export function restore(
  branch: readonly { type: string; customType?: string; data?: unknown }[],
): Settings {
  const saved = branch.findLast(
    (e) => e.type === "custom" && e.customType === STATE,
  )?.data;
  if (!saved || typeof saved !== "object") return DEFAULTS;
  const { mode: stored, limit, minutes } = saved as Partial<Settings>;
  const mode = parseMode(stored, true);
  if (
    !mode ||
    !integer(limit, 0, 20) ||
    (minutes !== undefined && !integer(minutes, 1, 1440))
  )
    return DEFAULTS;
  return { mode, limit, minutes };
}

export function change(current: Settings, args: string): Settings | undefined {
  const command = args.trim().toLowerCase();
  if (!command) return { ...current, mode: current.mode === "off" ? "on" : "off" };
  const mode = parseMode(command);
  if (mode) return { ...current, mode };
  if (command === "budget default") return { mode: current.mode, limit: current.limit };
  const match = /^(limit|budget)\s+(\d{1,4})$/.exec(command);
  if (!match) return;
  const value = Number(match[2]);
  if (match[1] === "limit" && integer(value, 0, 20)) return { ...current, limit: value };
  if (match[1] === "budget" && integer(value, 1, 1440))
    return { ...current, minutes: value };
}
