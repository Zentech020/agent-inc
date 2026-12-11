import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { arena as arenaConfig, getAgentConfig, type ArenaPolicy } from "../config";
import type { AgentConfig } from "../config/schema";
import { schema, type DB } from "../db/client";
import type { RunStatus } from "../db/schema";
import { budgetStatus, recordLedger } from "../ledger/ledger";
import { getScorecard } from "../ledger/scorecard";
import { systemClock, type Clock } from "../lib/clock";
import { microsToUsd, usdToMicros } from "../lib/money";
import { redactSecrets, redactValue } from "../lib/redact";
import { estimateTokens, truncate } from "../lib/tokens";
import type { AssistantMessage, ChatMessage, ModelProvider } from "../llm/types";
import { createServices, type Services } from "../services";
import { createDefaultRegistry } from "../tools";
import type { ToolRegistry } from "../tools/registry";
import type { ToolContext } from "../tools/types";
import { buildHistoryWindow, buildSystemMessage, buildTriggerMessage, recentRunSummaries } from "./context";
import { acquireAgentLock, releaseAgentLock, renewAgentLock } from "./lock";
import { silentLogger, type RunLogger } from "./logger";
import { ensureAgent, killState, resolveAgentConfig } from "./state";
import type { Trigger } from "./trigger";

/** Max characters of a single tool result sent back to the model (full output is stored). */
const TOOL_RESULT_MAX_CHARS = 16_000;

export interface RunDeps {
  db: DB;
  provider: ModelProvider;
  dryRun: boolean;
  clock?: Clock;
  logger?: RunLogger;
  registry?: ToolRegistry;
  /** External services. Default: createServices({ dryRun }). */
  services?: Services;
  /** Override config and policy (tests). */
  config?: AgentConfig;
  policy?: ArenaPolicy;
  tz?: string;
  publicBaseUrl?: string;
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  stopReason: string | null;
  summary: string | null;
  steps: number;
  costUsd: number;
}

export type StepOutcome =
  | { done: false }
  | { done: true; status: Exclude<RunStatus, "running" | "skipped" | "failed">; stopReason: string };

type Run = typeof schema.runs.$inferSelect;

async function resolve(agentId: string, deps: RunDeps) {
  const cfg = deps.config ?? (await resolveAgentConfig(deps.db, agentId, getAgentConfig(agentId)));
  const publicBaseUrl = deps.publicBaseUrl ?? arenaConfig.publicBaseUrl;
  return {
    cfg,
    clock: deps.clock ?? systemClock,
    log: deps.logger ?? silentLogger,
    registry: deps.registry ?? createDefaultRegistry(),
    tz: deps.tz ?? arenaConfig.timezone,
    shopUrl: `${publicBaseUrl}/shop/${cfg.id}`,
    services: deps.services ?? createServices({ dryRun: deps.dryRun, publicBaseUrl }),
    policy: deps.policy ?? arenaConfig.policy,
  };
}

/**
 * Create the run and freeze its context. Returns `skipped` (with a finished run row) when a kill
 * switch is on or the weekly token budget is gone, so no model call is ever made.
 */
export async function startRun(
  agentId: string,
  trigger: Trigger,
  deps: RunDeps,
): Promise<{ runId: string; skipped?: RunResult }> {
  const { cfg, clock, log, tz, shopUrl } = await resolve(agentId, deps);
  const { db } = deps;
  await ensureAgent(db, cfg);

  const kill = await killState(db, cfg.id);
  const budget = await budgetStatus(db, cfg, clock.now(), tz);
  const skipReason = kill.killed ? `killed: ${kill.reason}` : budget.token.left <= 0 ? "weekly_token_budget_exhausted" : null;

  const [run] = await db
    .insert(schema.runs)
    .values({
      agentId: cfg.id,
      triggerType: trigger.type,
      triggerPayload: redactValue(trigger.payload ?? {}),
      model: cfg.model,
      dryRun: deps.dryRun,
      status: skipReason ? "skipped" : "running",
      stopReason: skipReason,
      startedAt: clock.now(),
      endedAt: skipReason ? clock.now() : null,
    })
    .returning({ id: schema.runs.id });
  const runId = run!.id;
  if (skipReason) {
    const r: RunResult = { runId, status: "skipped", stopReason: skipReason, summary: null, steps: 0, costUsd: 0 };
    log.runEnd(r);
    return { runId, skipped: r };
  }
  log.runStart({ runId, agentId: cfg.id, model: cfg.model, trigger: trigger.type, dryRun: deps.dryRun });

  const [system, history, scorecard, summaries] = await Promise.all([
    buildSystemMessage(db, cfg, shopUrl),
    buildHistoryWindow(db, cfg.id, runId, cfg.limits.historyWindowTokens),
    getScorecard(db, cfg, clock.now(), tz),
    recentRunSummaries(db, cfg.id, runId),
  ]);
  const triggerMsg = buildTriggerMessage({
    trigger: { ...trigger, payload: redactValue(trigger.payload) },
    now: clock.now(), tz, scorecard, summaries, maxSteps: cfg.limits.maxSteps,
  });
  await db.update(schema.runs).set({ prefix: [system, ...history] }).where(eq(schema.runs.id, runId));
  await persistMessage(db, cfg.id, runId, triggerMsg, clock);
  return { runId };
}

async function persistMessage(db: DB, agentId: string, runId: string, message: ChatMessage, clock: Clock) {
  await db.insert(schema.messages).values({
    agentId, runId, role: message.role as "user" | "assistant" | "tool", message, tokenEstimate: estimateTokens(message), createdAt: clock.now(),
  });
}

async function loadRun(db: DB, runId: string): Promise<Run> {
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run) throw new Error(`Unknown run ${runId}`);
  return run;
}

/**
 * One step: check limits, call the model once, execute its tool calls. Stateless: the
 * conversation is rebuilt from the database, so a step can run in a fresh process (Inngest).
 * If the previous attempt died between the model call and its tools, only the missing tool
 * calls are executed (the model is not called again).
 */
export async function runStep(runId: string, deps: RunDeps): Promise<StepOutcome> {
  const { db, provider } = deps;
  let run = await loadRun(db, runId);
  if (run.status !== "running") throw new Error(`Run ${runId} is ${run.status}`);
  const { cfg, clock, log, registry, tz, shopUrl, services, policy } = await resolve(run.agentId, deps);

  const rows = await db
    .select({ message: schema.messages.message })
    .from(schema.messages)
    .where(eq(schema.messages.runId, runId))
    .orderBy(asc(schema.messages.id));
  const runMsgs = rows.map((r) => r.message as ChatMessage);

  let pendingEnd: string | null = null;
  const toolCtx: ToolContext = {
    agentId: cfg.id, runId, config: cfg, db, clock, dryRun: run.dryRun, tz, services, shopUrl, policy,
    isKilled: async () => (await killState(db, cfg.id)).killed,
    endRun(summary) {
      pendingEnd = summary;
    },
  };

  // Resume an interrupted tool batch.
  const last = runMsgs[runMsgs.length - 1];
  let assistant: AssistantMessage | null = null;
  let step = run.steps;
  if (last?.role === "tool" || (last?.role === "assistant" && last.tool_calls?.length)) {
    for (let i = runMsgs.length - 1; i >= 0; i--) {
      const m = runMsgs[i]!;
      if (m.role === "assistant") { assistant = m; break; }
    }
    const answered = new Set(runMsgs.filter((m) => m.role === "tool").map((m) => (m as { tool_call_id: string }).tool_call_id));
    if (assistant && assistant.tool_calls?.every((c) => answered.has(c.id))) assistant = null;
  }

  if (!assistant) {
    const limit = await checkLimits(db, cfg, run, clock, tz);
    if (limit) return { done: true, status: "stopped", stopReason: limit };

    step = run.steps + 1;
    const tools = registry.toOpenAI();
    const convo = [...((run.prefix as ChatMessage[] | null) ?? []), ...runMsgs];
    let res;
    try {
      res = await provider.complete({ model: cfg.model, messages: convo, tools, maxOutputTokens: cfg.limits.maxOutputTokens });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await db.insert(schema.modelCalls).values({ agentId: cfg.id, runId, step, model: cfg.model, latencyMs: 0, error: msg, createdAt: clock.now() });
      throw err;
    }
    const costMicros = usdToMicros(res.usage.costUsd);
    const [mc] = await db
      .insert(schema.modelCalls)
      .values({
        agentId: cfg.id, runId, step, model: cfg.model, servedModel: res.servedModel, generationId: res.generationId,
        promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens, cachedTokens: res.usage.cachedTokens,
        costMicros, latencyMs: res.latencyMs, finishReason: res.finishReason, createdAt: clock.now(),
      })
      .returning({ id: schema.modelCalls.id });
    if (costMicros > 0) {
      await recordLedger(db, {
        agentId: cfg.id, type: "token_cost", amountMicros: costMicros, description: `${cfg.model} step ${step}`,
        ref: `model_call:${mc!.id}`, runId, occurredAt: clock.now(),
      });
    }
    [run] = await db
      .update(schema.runs)
      .set({
        steps: step,
        promptTokens: run.promptTokens + res.usage.promptTokens,
        completionTokens: run.completionTokens + res.usage.completionTokens,
        costMicros: run.costMicros + costMicros,
      })
      .where(eq(schema.runs.id, runId))
      .returning() as [Run];
    log.modelCall({ step, ...res.usage, latencyMs: res.latencyMs });

    assistant = res.message;
    await persistMessage(db, cfg.id, runId, assistant, clock);
    log.assistant({ step, message: assistant });

    if (!assistant.tool_calls?.length) {
      const text = typeof assistant.content === "string" ? truncate(assistant.content, 2000) : null;
      if (!run.summary && text) await db.update(schema.runs).set({ summary: text }).where(eq(schema.runs.id, runId));
      return { done: true, status: "completed", stopReason: "no_more_tool_calls" };
    }
  }

  const answered = new Set(runMsgs.filter((m) => m.role === "tool").map((m) => (m as { tool_call_id: string }).tool_call_id));
  for (const call of assistant.tool_calls ?? []) {
    if (call.type !== "function" || answered.has(call.id)) continue;
    const exec = await registry.execute(call.function.name, call.function.arguments, toolCtx);
    await db.insert(schema.toolCalls).values({
      agentId: cfg.id, runId, step, toolCallId: call.id, name: call.function.name,
      input: redactValue(exec.parsedInput ?? null), output: redactValue(exec.output ?? null),
      isError: exec.isError, durationMs: exec.durationMs, createdAt: clock.now(),
    });
    const raw = typeof exec.output === "string" ? exec.output : JSON.stringify(exec.output);
    const toolMsg: ChatMessage = { role: "tool", tool_call_id: call.id, content: truncate(redactSecrets(raw), TOOL_RESULT_MAX_CHARS) };
    await persistMessage(db, cfg.id, runId, toolMsg, clock);
    log.toolCall({ step, name: call.function.name, input: exec.parsedInput, output: exec.output, isError: exec.isError, durationMs: exec.durationMs });
  }

  if (pendingEnd !== null) {
    await db.update(schema.runs).set({ endRequested: true, summary: pendingEnd }).where(eq(schema.runs.id, runId));
  }
  const fresh = await loadRun(db, runId);
  if (fresh.endRequested) return { done: true, status: "completed", stopReason: "end_run" };
  return { done: false };
}

/** Close the run row. Idempotent. */
export async function finishRun(
  runId: string,
  outcome: { status: Exclude<RunStatus, "running" | "skipped">; stopReason: string; error?: string },
  deps: Pick<RunDeps, "db" | "clock" | "logger">,
): Promise<RunResult> {
  const clock = deps.clock ?? systemClock;
  const [updated] = await deps.db
    .update(schema.runs)
    .set({ status: outcome.status, stopReason: outcome.stopReason, error: outcome.error ?? null, endedAt: clock.now() })
    .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, "running")))
    .returning();
  const run = updated ?? (await loadRun(deps.db, runId));
  const result: RunResult = {
    runId, status: run.status, stopReason: run.stopReason, summary: run.summary, steps: run.steps, costUsd: microsToUsd(run.costMicros),
  };
  if (updated) (deps.logger ?? silentLogger).runEnd(result);
  return result;
}

/**
 * In-process driver (CLI, tests): lock, start, step until done, finish, unlock.
 * The Inngest function drives the same three phases as durable steps.
 */
export async function runAgent(agentId: string, trigger: Trigger, deps: RunDeps): Promise<RunResult> {
  const owner = `local:${randomUUID()}`;
  if (!(await acquireAgentLock(deps.db, agentId, owner))) {
    throw new Error(`Agent "${agentId}" already has a run in progress`);
  }
  try {
    const { runId, skipped } = await startRun(agentId, trigger, deps);
    if (skipped) return skipped;
    try {
      for (;;) {
        await renewAgentLock(deps.db, agentId, owner);
        const out = await runStep(runId, deps);
        if (out.done) return await finishRun(runId, out, deps);
      }
    } catch (err) {
      const error = err instanceof Error ? (err.stack ?? err.message) : String(err);
      return await finishRun(runId, { status: "failed", stopReason: "error", error }, deps);
    }
  } finally {
    await releaseAgentLock(deps.db, agentId, owner);
  }
}

async function checkLimits(db: DB, cfg: AgentConfig, run: Run, clock: Clock, tz: string): Promise<string | null> {
  if (run.steps >= cfg.limits.maxSteps) return "max_steps";
  if (run.promptTokens + run.completionTokens >= cfg.limits.maxTokensPerRun) return "max_tokens_per_run";
  if (cfg.limits.maxRunCostUsd !== undefined && run.costMicros >= usdToMicros(cfg.limits.maxRunCostUsd)) return "max_run_cost";
  const kill = await killState(db, cfg.id);
  if (kill.killed) return `killed: ${kill.reason}`;
  // Hard weekly stop. The next call is assumed to cost about as much as the last one
  // (context only grows within a run), so we stop before overshooting rather than after.
  const [lastCall] = await db
    .select({ cost: schema.modelCalls.costMicros })
    .from(schema.modelCalls)
    .where(and(eq(schema.modelCalls.runId, run.id), isNull(schema.modelCalls.error)))
    .orderBy(desc(schema.modelCalls.id))
    .limit(1);
  const b = await budgetStatus(db, cfg, clock.now(), tz);
  if (b.token.left - (lastCall?.cost ?? 0) <= 0) return "weekly_token_budget";
  return null;
}
