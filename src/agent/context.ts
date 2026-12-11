import { and, desc, eq, isNotNull, ne } from "drizzle-orm";
import type { AgentConfig } from "../config/schema";
import { schema, type DB } from "../db/client";
import type { ChatMessage } from "../llm/types";
import type { Scorecard } from "../ledger/scorecard";
import { truncate } from "../lib/tokens";
import { loadPrompt, renderTemplate } from "./prompt";
import { readMemory } from "./state";
import { describeTrigger, type Trigger } from "./trigger";

const OLD_TOOL_OUTPUT_MAX_CHARS = 1_500;
const HISTORY_FETCH_LIMIT = 600;
const RECENT_SUMMARIES = 10;
const SUMMARY_MAX_CHARS = 500;

/** System message: stable across runs (prompt + memory as of run start) so it caches well. */
export async function buildSystemMessage(db: DB, cfg: AgentConfig, shopUrl: string): Promise<ChatMessage> {
  const template = await loadPrompt("system.md");
  const head = renderTemplate(template, {
    displayName: cfg.displayName,
    weeklySpendBudgetUsd: cfg.weeklySpendBudgetUsd,
    weeklyTokenBudgetUsd: cfg.weeklyTokenBudgetUsd,
    maxSteps: cfg.limits.maxSteps,
    shopUrl,
  });
  const [policy, rules] = await Promise.all([
    readMemory(db, cfg.id, "POLICY.md"),
    readMemory(db, cfg.id, "rules-learned.md"),
  ]);
  const content = `${head.trim()}\n\n<file name="POLICY.md">\n${policy.trim()}\n</file>\n\n<file name="rules-learned.md">\n${rules.trim()}\n</file>`;
  return { role: "system", content };
}

type StoredMsg = { runId: string; message: ChatMessage; tokenEstimate: number };

/**
 * Drop an unfinished tail (assistant tool_calls without all their results), so a crashed run
 * never produces an invalid conversation.
 */
export function sanitizeRun(msgs: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role === "assistant" && m.tool_calls?.length) {
      const ids = new Set(m.tool_calls.map((c) => c.id));
      const results: ChatMessage[] = [];
      let j = i + 1;
      while (j < msgs.length && msgs[j]!.role === "tool") {
        const t = msgs[j] as Extract<ChatMessage, { role: "tool" }>;
        if (ids.delete(t.tool_call_id)) results.push(t);
        j++;
      }
      if (ids.size > 0) break;
      out.push(m, ...results);
      i = j - 1;
    } else if (m.role === "tool") {
      continue; // orphan
    } else {
      out.push(m);
    }
  }
  return out;
}

const OLD_ARG_STRING_MAX_CHARS = 400;

/** Shorten long strings inside tool-call arguments while keeping them valid JSON. */
function shrinkArgs(args: string): string {
  if (args.length <= OLD_ARG_STRING_MAX_CHARS) return args;
  try {
    const walk = (v: unknown): unknown =>
      typeof v === "string" ? truncate(v, OLD_ARG_STRING_MAX_CHARS)
      : Array.isArray(v) ? v.map(walk)
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
      : v;
    return JSON.stringify(walk(JSON.parse(args)));
  } catch {
    return "{}";
  }
}

export function shrinkForWindow(m: ChatMessage): ChatMessage {
  if (m.role === "tool" && typeof m.content === "string") {
    return { ...m, content: truncate(m.content, OLD_TOOL_OUTPUT_MAX_CHARS) };
  }
  if (m.role === "assistant" && m.tool_calls?.length) {
    return {
      ...m,
      tool_calls: m.tool_calls.map((tc) =>
        tc.type === "function" ? { ...tc, function: { ...tc.function, arguments: shrinkArgs(tc.function.arguments) } } : tc,
      ),
    };
  }
  return m;
}

/**
 * Sliding window over prior runs: the most recent whole runs that fit in `budgetTokens`.
 * Whole runs keep the conversation valid (each starts with a user trigger message).
 * Old tool outputs are truncated; the full history stays in the database.
 */
export async function buildHistoryWindow(
  db: DB, agentId: string, currentRunId: string, budgetTokens: number,
): Promise<ChatMessage[]> {
  const rows = await db
    .select({ runId: schema.messages.runId, message: schema.messages.message, tokenEstimate: schema.messages.tokenEstimate })
    .from(schema.messages)
    .where(and(eq(schema.messages.agentId, agentId), ne(schema.messages.runId, currentRunId)))
    .orderBy(desc(schema.messages.id))
    .limit(HISTORY_FETCH_LIMIT);

  const runsNewestFirst: StoredMsg[][] = [];
  for (const r of rows as StoredMsg[]) {
    const last = runsNewestFirst[runsNewestFirst.length - 1];
    if (last && last[0]!.runId === r.runId) last.push(r);
    else runsNewestFirst.push([r]);
  }
  // The oldest group may be cut off by the fetch limit; only use it if it starts with its user message.
  const window: ChatMessage[][] = [];
  let used = 0;
  for (const group of runsNewestFirst) {
    const ordered = group.slice().reverse();
    if (ordered[0]!.message.role !== "user") break;
    const msgs = sanitizeRun(ordered.map((g) => shrinkForWindow(g.message)));
    const cost = msgs.reduce((n, m) => n + Math.ceil(JSON.stringify(m).length / 4), 0);
    if (used + cost > budgetTokens) break;
    used += cost;
    window.unshift(msgs);
  }
  return window.flat();
}

export async function recentRunSummaries(db: DB, agentId: string, currentRunId: string) {
  return db
    .select({ startedAt: schema.runs.startedAt, triggerType: schema.runs.triggerType, summary: schema.runs.summary, status: schema.runs.status })
    .from(schema.runs)
    .where(and(eq(schema.runs.agentId, agentId), ne(schema.runs.id, currentRunId), isNotNull(schema.runs.summary)))
    .orderBy(desc(schema.runs.startedAt))
    .limit(RECENT_SUMMARIES);
}

export function buildTriggerMessage(opts: {
  trigger: Trigger;
  now: Date;
  tz: string;
  scorecard: Scorecard;
  summaries: Awaited<ReturnType<typeof recentRunSummaries>>;
  maxSteps: number;
}): ChatMessage {
  const local = opts.now.toLocaleString("en-GB", { timeZone: opts.tz, dateStyle: "full", timeStyle: "short" });
  const parts = [
    `# Wake-up: ${opts.trigger.type}`,
    `Time: ${local} (${opts.tz}), ${opts.now.toISOString()}`,
    describeTrigger(opts.trigger),
  ];
  if (opts.trigger.payload && Object.keys(opts.trigger.payload).length) {
    parts.push("```json\n" + JSON.stringify(opts.trigger.payload) + "\n```");
  }
  parts.push("# Scorecard (USD, from the arena ledger)", "```json\n" + JSON.stringify(opts.scorecard) + "\n```");
  if (opts.summaries.length) {
    parts.push(
      "# Your recent run summaries (newest first)",
      opts.summaries
        .map((s) => `- ${s.startedAt.toISOString().slice(0, 16)} [${s.triggerType}, ${s.status}] ${truncate(s.summary ?? "", SUMMARY_MAX_CHARS)}`)
        .join("\n"),
    );
  }
  parts.push(`You have up to ${opts.maxSteps} steps in this run. Call end_run when you are done.`);
  return { role: "user", content: parts.join("\n\n") };
}
