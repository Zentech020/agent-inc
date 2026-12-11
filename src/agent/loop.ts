import { eq } from "drizzle-orm";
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
import type { ChatMessage, ModelProvider } from "../llm/types";
import { createServices, type Services } from "../services";
import { createDefaultRegistry } from "../tools";
import type { ToolRegistry } from "../tools/registry";
import type { ToolContext } from "../tools/types";
import { buildHistoryWindow, buildSystemMessage, buildTriggerMessage, recentRunSummaries } from "./context";
import { silentLogger, type RunLogger } from "./logger";
import { ensureAgent, killState } from "./state";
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

export async function runAgent(agentId: string, trigger: Trigger, deps: RunDeps): Promise<RunResult> {
  const cfg = deps.config ?? getAgentConfig(agentId);
  const { db, provider } = deps;
  const clock = deps.clock ?? systemClock;
  const log = deps.logger ?? silentLogger;
  const registry = deps.registry ?? createDefaultRegistry();
  const tz = deps.tz ?? arenaConfig.timezone;
  const publicBaseUrl = deps.publicBaseUrl ?? arenaConfig.publicBaseUrl;
  const shopUrl = `${publicBaseUrl}/shop/${cfg.id}`;
  const services = deps.services ?? createServices({ dryRun: deps.dryRun, publicBaseUrl });

  await ensureAgent(db, cfg);

  // Pre-flight guardrails: refuse to start a run at all.
  const kill = await killState(db, cfg.id);
  const budget = await budgetStatus(db, cfg, clock.now(), tz);
  const skipReason = kill.killed ? `killed: ${kill.reason}` : budget.token.left <= 0 ? "weekly_token_budget_exhausted" : null;

  const [run] = await db
    .insert(schema.runs)
    .values({
      agentId: cfg.id,
      triggerType: trigger.type,
      triggerPayload: trigger.payload ?? {},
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
    const r = { runId, status: "skipped" as const, stopReason: skipReason, summary: null, steps: 0, costUsd: 0 };
    log.runEnd(r);
    return r;
  }
  log.runStart({ runId, agentId: cfg.id, model: cfg.model, trigger: trigger.type, dryRun: deps.dryRun });

  const state = {
    steps: 0,
    promptTokens: 0,
    completionTokens: 0,
    costMicros: 0,
    lastCallCostMicros: 0,
    ended: false,
    summary: null as string | null,
  };

  const persist = async (message: ChatMessage) => {
    await db.insert(schema.messages).values({
      agentId: cfg.id,
      runId,
      role: message.role as "user" | "assistant" | "tool",
      message,
      tokenEstimate: estimateTokens(message),
      createdAt: clock.now(),
    });
  };

  const toolCtx: ToolContext = {
    agentId: cfg.id,
    runId,
    config: cfg,
    db,
    clock,
    dryRun: deps.dryRun,
    tz,
    services,
    shopUrl,
    policy: deps.policy ?? arenaConfig.policy,
    isKilled: async () => (await killState(db, cfg.id)).killed,
    endRun(summary) {
      state.ended = true;
      state.summary = summary;
    },
  };

  let status: RunStatus = "completed";
  let stopReason: string | null = null;
  let error: string | null = null;

  try {
    const [system, history, scorecard, summaries] = await Promise.all([
      buildSystemMessage(db, cfg, shopUrl),
      buildHistoryWindow(db, cfg.id, runId, cfg.limits.historyWindowTokens),
      getScorecard(db, cfg, clock.now(), tz),
      recentRunSummaries(db, cfg.id, runId),
    ]);
    const triggerMsg = buildTriggerMessage({ trigger: { ...trigger, payload: redactValue(trigger.payload) }, now: clock.now(), tz, scorecard, summaries, maxSteps: cfg.limits.maxSteps });
    await persist(triggerMsg);
    const convo: ChatMessage[] = [system, ...history, triggerMsg];
    const tools = registry.toOpenAI();

    for (;;) {
      // Limits are checked before every model call, so the conversation always ends in a valid state.
      const limit = await checkLimits(db, cfg, state, clock, tz);
      if (limit) {
        status = "stopped";
        stopReason = limit;
        break;
      }

      const step = ++state.steps;
      let res;
      try {
        res = await provider.complete({ model: cfg.model, messages: convo, tools, maxOutputTokens: cfg.limits.maxOutputTokens });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await db.insert(schema.modelCalls).values({
          agentId: cfg.id, runId, step, model: cfg.model, latencyMs: 0, error: msg, createdAt: clock.now(),
        });
        throw err;
      }

      const costMicros = usdToMicros(res.usage.costUsd);
      const [mc] = await db
        .insert(schema.modelCalls)
        .values({
          agentId: cfg.id,
          runId,
          step,
          model: cfg.model,
          servedModel: res.servedModel,
          generationId: res.generationId,
          promptTokens: res.usage.promptTokens,
          completionTokens: res.usage.completionTokens,
          cachedTokens: res.usage.cachedTokens,
          costMicros,
          latencyMs: res.latencyMs,
          finishReason: res.finishReason,
          createdAt: clock.now(),
        })
        .returning({ id: schema.modelCalls.id });
      if (costMicros > 0) {
        await recordLedger(db, {
          agentId: cfg.id,
          type: "token_cost",
          amountMicros: costMicros,
          description: `${cfg.model} step ${step}`,
          ref: `model_call:${mc!.id}`,
          runId,
          occurredAt: clock.now(),
        });
      }
      state.promptTokens += res.usage.promptTokens;
      state.completionTokens += res.usage.completionTokens;
      state.costMicros += costMicros;
      state.lastCallCostMicros = costMicros;
      log.modelCall({ step, ...res.usage, latencyMs: res.latencyMs });

      const assistant = res.message;
      convo.push(assistant);
      await persist(assistant);
      log.assistant({ step, message: assistant });

      const calls = assistant.tool_calls ?? [];
      if (calls.length === 0) {
        stopReason = "no_more_tool_calls";
        state.summary ??= typeof assistant.content === "string" ? truncate(assistant.content, 2000) : null;
        break;
      }

      for (const call of calls) {
        if (call.type !== "function") continue;
        const exec = await registry.execute(call.function.name, call.function.arguments, toolCtx);
        await db.insert(schema.toolCalls).values({
          agentId: cfg.id,
          runId,
          step,
          toolCallId: call.id,
          name: call.function.name,
          input: redactValue(exec.parsedInput ?? null),
          output: redactValue(exec.output ?? null),
          isError: exec.isError,
          durationMs: exec.durationMs,
          createdAt: clock.now(),
        });
        const raw = typeof exec.output === "string" ? exec.output : JSON.stringify(exec.output);
        const content = truncate(redactSecrets(raw), TOOL_RESULT_MAX_CHARS);
        const toolMsg: ChatMessage = { role: "tool", tool_call_id: call.id, content };
        convo.push(toolMsg);
        await persist(toolMsg);
        log.toolCall({ step, name: call.function.name, input: exec.parsedInput, output: exec.output, isError: exec.isError, durationMs: exec.durationMs });
      }

      if (state.ended) {
        stopReason = "end_run";
        break;
      }
    }
  } catch (err) {
    status = "failed";
    error = err instanceof Error ? (err.stack ?? err.message) : String(err);
    stopReason = "error";
  }

  await db
    .update(schema.runs)
    .set({
      status,
      stopReason,
      summary: state.summary,
      steps: state.steps,
      promptTokens: state.promptTokens,
      completionTokens: state.completionTokens,
      costMicros: state.costMicros,
      error,
      endedAt: clock.now(),
    })
    .where(eq(schema.runs.id, runId));

  const result: RunResult = {
    runId, status, stopReason, summary: state.summary, steps: state.steps, costUsd: microsToUsd(state.costMicros),
  };
  log.runEnd(result);
  return result;
}

async function checkLimits(
  db: DB,
  cfg: AgentConfig,
  s: { steps: number; promptTokens: number; completionTokens: number; costMicros: number; lastCallCostMicros: number },
  clock: Clock,
  tz: string,
): Promise<string | null> {
  if (s.steps >= cfg.limits.maxSteps) return "max_steps";
  if (s.promptTokens + s.completionTokens >= cfg.limits.maxTokensPerRun) return "max_tokens_per_run";
  if (cfg.limits.maxRunCostUsd !== undefined && s.costMicros >= usdToMicros(cfg.limits.maxRunCostUsd)) return "max_run_cost";
  const kill = await killState(db, cfg.id);
  if (kill.killed) return `killed: ${kill.reason}`;
  // Hard weekly stop. The next call is assumed to cost about as much as the last one
  // (context only grows within a run), so we stop before overshooting rather than after.
  const b = await budgetStatus(db, cfg, clock.now(), tz);
  if (b.token.left - s.lastCallCostMicros <= 0) return "weekly_token_budget";
  return null;
}

