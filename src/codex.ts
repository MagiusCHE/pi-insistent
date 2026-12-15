import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

interface Model {
  provider: string;
  api: string;
  id: string;
  baseUrl: string;
  compat?: object;
}

export interface Policy {
  model: string;
  instructions: string;
  persistentEffort?: true;
  budget?: {
    instructions: string;
    seconds: number;
    refresh?: number;
    template: string;
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 32_768;
}

function seconds(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 86_400
  );
}

export function compatible(model: Model | undefined): model is Model {
  return (
    model?.provider === "openai-codex" &&
    model.api === "openai-codex-responses" &&
    /^https:\/\/chatgpt\.com\/backend-api(?:\/codex(?:\/responses)?)?\/?$/.test(
      model.baseUrl,
    )
  );
}

// Model-specific text is kept in memory only. Do not copy the rest of the catalog.
export function parsePolicy(catalog: unknown, model: string): Policy | undefined {
  if (!record(catalog) || !Array.isArray(catalog.models)) return;
  const matches = catalog.models.filter((m) => record(m) && m.slug === model);
  if (matches.length !== 1) return;
  const messages: unknown = matches[0].model_messages;
  if (!record(messages) || !text(messages.persistent_instructions)) return;
  const policy: Policy = { model, instructions: messages.persistent_instructions.trim() };
  // Some models publish guidance without offering Persistent as an effort.
  const levels: unknown = matches[0].supported_reasoning_levels;
  if (
    Array.isArray(levels) &&
    levels.some((level) => record(level) && level.effort === "persistent")
  ) {
    policy.persistentEffort = true;
  }
  const b = messages.persistent_turn_budget;
  if (record(b) && text(b.instructions) && seconds(b.budget_seconds)) {
    policy.budget = {
      instructions: b.instructions,
      seconds: b.budget_seconds,
      refresh:
        seconds(b.refresh_interval_seconds) &&
        b.refresh_interval_seconds < b.budget_seconds
          ? b.refresh_interval_seconds
          : undefined,
      template:
        text(b.deadline_template) && /\{\{\s*deadline\s*\}\}/.test(b.deadline_template)
          ? b.deadline_template
          : "The task deadline is {{ deadline }}.",
    };
  }
  return policy;
}

export async function loadPolicy(model: Model | undefined): Promise<Policy | undefined> {
  if (!compatible(model)) return;
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  if (!isAbsolute(home)) return;
  const path = join(home, "models_cache.json");
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return;
    return parsePolicy(JSON.parse(await readFile(path, "utf8")), model.id);
  } catch {
    // Missing, unreadable or concurrently rewritten catalog: use portable mode.
    return;
  }
}

function contains(content: unknown, needle: string): boolean {
  if (typeof content === "string") return content.includes(needle);
  return (
    Array.isArray(content) &&
    content.some(
      (p) => record(p) && typeof p.text === "string" && p.text.includes(needle),
    )
  );
}

// openai/codex rust-v0.177.4, protocol/src/openai_models/reasoning_effort.rs.
// This is the Responses spelling of Persistent, NOT Pi's thinking level "off".
export const PERSISTENT_EFFORT = "disabled";

function utc(ms: number) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

function developer(content: string) {
  return { role: "developer", content };
}

function effortUpdate(item: unknown): item is Record<string, unknown> & {
  reasoning: Record<string, unknown>;
} {
  return (
    record(item) &&
    item.type === "configuration_update" &&
    record(item.reasoning) &&
    typeof item.reasoning.effort === "string"
  );
}

function deadlineText(budget: Policy["budget"], ms: number) {
  return budget
    ? budget.template.replace(/\{\{\s*deadline\s*\}\}/g, utc(ms))
    : `The task deadline is ${utc(ms)}.`;
}

// Pi rebuilds the full input on every call, then computes WebSocket deltas.
// Replay clock readings at their original boundaries, not at the head. Retain
// only offsets and times, never raw request bodies, images or tool output.
export class CodexTurn {
  private start = -1;
  private initialDeadline = 0;
  private lastClock?: number;
  private lastDeadline = 0;
  private readonly clocks = new Map<number, { now: number; renewal?: number }>();
  requests = 0;

  resetWindow() {
    this.start = -1;
    this.lastClock = undefined;
    this.clocks.clear();
  }

  private markClock(input: unknown[], now: number, deadline: number) {
    // Pi emits an effort change after the prompt and before its first reply.
    const tail = input.length - (effortUpdate(input.at(-1)) ? 1 : 0);
    const renewed = deadline !== this.lastDeadline;
    if (
      !renewed &&
      (this.clocks.has(tail) ||
        (this.lastClock !== undefined && now - this.lastClock < 1000))
    )
      return;
    this.clocks.set(tail, { now, renewal: renewed ? deadline : undefined });
    this.lastClock = now;
    this.lastDeadline = deadline;
  }

  project(
    payload: unknown,
    model: Model | undefined,
    policy: Policy,
    deadline: number,
    customCap: boolean,
    now: number,
  ): (Record<string, unknown> & { input: unknown[] }) | undefined {
    if (
      !compatible(model) ||
      model.id !== policy.model ||
      !record(payload) ||
      payload.model !== model.id ||
      !Array.isArray(payload.input) ||
      (payload.reasoning !== undefined && !record(payload.reasoning)) ||
      now >= deadline
    )
      return;
    const input: unknown[] = payload.input;
    const user = input.findLastIndex((item) => record(item) && item.role === "user");
    if (
      user < 0 ||
      contains(payload.instructions, policy.instructions) ||
      input.some(
        (item) =>
          record(item) &&
          (item.role === "developer" || item.role === "system") &&
          contains(item.content, policy.instructions),
      )
    )
      return;

    const native = policy.persistentEffort;
    const budget = customCap ? undefined : policy.budget;
    const anchor = input[this.start];
    if (!record(anchor) || anchor.role !== "user") {
      this.resetWindow();
      this.start = user;
      this.initialDeadline = this.lastDeadline = deadline;
    }
    const firstDeadline = deadlineText(budget, native ? this.initialDeadline : deadline);
    const guidance = [
      developer(`<persistent_mode>\n${policy.instructions}\n</persistent_mode>`),
    ];
    if (budget) {
      guidance.push(
        developer(
          `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${firstDeadline}`,
        ),
      );
    } else if (native) {
      guidance.push(developer(firstDeadline));
    }
    const projected: unknown[] = [...input.slice(0, this.start), ...guidance];
    if (!native) {
      this.requests++;
      return { ...payload, input: projected.concat(input.slice(this.start)) };
    }

    // A cached Pi session can pin an earlier effort and send the new one as
    // a trailing configuration_update. Set both for this turn on the wire.
    this.markClock(input, now, deadline);
    const midTurn = record(model.compat) && model.compat.supportsMidConvoEffort === true;
    for (let i = this.start; i <= input.length; i++) {
      const mark = this.clocks.get(i);
      if (mark) {
        if (mark.renewal !== undefined) {
          projected.push(
            developer(
              `<developer_instructions>${deadlineText(budget, mark.renewal)} This replaces the previous task deadline.</developer_instructions>`,
            ),
          );
        }
        projected.push(
          developer(
            `<current_time_reminder>It is ${utc(mark.now)}.</current_time_reminder>`,
          ),
        );
      }
      if (i === this.start + 1 && midTurn && !effortUpdate(input[i])) {
        projected.push({
          type: "configuration_update",
          reasoning: { effort: PERSISTENT_EFFORT },
        });
      }
      if (i === input.length) break;
      const item = input[i];
      projected.push(
        effortUpdate(item)
          ? { ...item, reasoning: { ...item.reasoning, effort: PERSISTENT_EFFORT } }
          : item,
      );
    }
    this.requests++;
    return {
      ...payload,
      reasoning: { ...payload.reasoning, effort: PERSISTENT_EFFORT },
      input: projected,
    };
  }
}
