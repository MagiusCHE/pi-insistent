import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

interface Model {
  provider: string;
  api: string;
  id: string;
  baseUrl: string;
}

export interface Policy {
  model: string;
  instructions: string;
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
  const policy: Policy = { model, instructions: messages.persistent_instructions };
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

// Operate on a copy of the serialized request, never Pi's transcript. A provider
// swap, router, proxy or unexpected request format must not receive catalog text.
export function addPolicy(
  payload: unknown,
  model: Model | undefined,
  policy: Policy,
  deadline: number,
  customCap: boolean,
) {
  if (
    !compatible(model) ||
    model.id !== policy.model ||
    !record(payload) ||
    payload.model !== model.id ||
    !Array.isArray(payload.input) ||
    !payload.input.length
  )
    return;
  const input: unknown[] = payload.input;
  if (
    contains(payload.instructions, policy.instructions) ||
    input.some(
      (item) =>
        record(item) &&
        (item.role === "developer" || item.role === "system") &&
        contains(item.content, policy.instructions),
    )
  )
    return;

  const guidance = [policy.instructions];
  // A local time cap supersedes the catalog's own duration and refresh policy.
  const budget = customCap ? undefined : policy.budget;
  if (budget) {
    guidance.push(
      budget.instructions,
      budget.template.replace(
        /\{\{\s*deadline\s*\}\}/g,
        new Date(deadline).toISOString(),
      ),
    );
  }
  guidance.push(
    "Pi Insistent applies only to the current request. Time is a ceiling, not a quota. Respect the user's scope, approvals, stop requests and available Pi tools; never assume access to Codex-only tools.",
  );
  const first = input.findIndex((item) => record(item) && item.role === "user");
  const index = first < 0 ? input.length : first;
  const additions = guidance.map((content) => ({ role: "developer", content }));
  return {
    ...payload,
    input: [...input.slice(0, index), ...additions, ...input.slice(index)],
  };
}
