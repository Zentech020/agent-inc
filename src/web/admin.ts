import { and, asc, desc, eq, inArray, lt, ne } from "drizzle-orm";
import { lockHolder } from "../agent/lock";
import { GLOBAL_KILL_KEY, resolveAgentConfig } from "../agent/state";
import { agentConfigs, arena } from "../config";
import { schema, type DB } from "../db/client";
import { budgetStatus } from "../ledger/ledger";
import type { ChatMessage } from "../llm/types";
import { microsToUsd } from "../lib/money";

/** Read models and mutations for /admin (operator only; may include private data). */

export async function getAdminOverview(db: DB, now = new Date()) {
  const [g] = await db.select().from(schema.settings).where(eq(schema.settings.key, GLOBAL_KILL_KEY));
  const agents = await Promise.all(
    agentConfigs.map(async (base, slot) => {
      const cfg = await resolveAgentConfig(db, base.id, base);
      const [[row], lock, b, recent, [pendingApprovals], [pendingPosts]] = await Promise.all([
        db.select().from(schema.agents).where(eq(schema.agents.id, base.id)),
        lockHolder(db, base.id),
        budgetStatus(db, cfg, now, arena.timezone),
        db.select().from(schema.runs).where(eq(schema.runs.agentId, base.id)).orderBy(desc(schema.runs.startedAt)).limit(5),
        db.select({ id: schema.approvals.id }).from(schema.approvals)
          .where(and(eq(schema.approvals.agentId, base.id), eq(schema.approvals.status, "pending"))),
        db.select({ id: schema.postDrafts.id }).from(schema.postDrafts)
          .where(and(eq(schema.postDrafts.agentId, base.id), eq(schema.postDrafts.status, "pending"))),
      ]);
      return {
        slot,
        id: base.id,
        displayName: base.displayName,
        model: base.model,
        wakeSchedule: base.wakeSchedule,
        killed: row?.killed ?? false,
        running: !!lock && lock.expiresAt > now,
        budgets: {
          configTokenUsd: base.weeklyTokenBudgetUsd,
          configSpendUsd: base.weeklySpendBudgetUsd,
          tokenUsd: cfg.weeklyTokenBudgetUsd,
          spendUsd: cfg.weeklySpendBudgetUsd,
          tokenOverridden: row?.tokenBudgetMicros != null,
          spendOverridden: row?.spendBudgetMicros != null,
          tokenUsedUsd: microsToUsd(b.token.used),
          spendUsedUsd: microsToUsd(b.spend.used),
          spendPendingUsd: microsToUsd(b.spend.pending),
        },
        recentRuns: recent.map(runRow),
        hasPendingApproval: !!pendingApprovals,
        hasPendingPost: !!pendingPosts,
      };
    }),
  );
  return { globalKill: g?.value === true, agents };
}

function runRow(r: typeof schema.runs.$inferSelect) {
  return {
    id: r.id, agentId: r.agentId, trigger: r.triggerType, status: r.status, stopReason: r.stopReason,
    steps: r.steps, costUsd: microsToUsd(r.costMicros), startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt?.toISOString() ?? null, summary: r.summary, dryRun: r.dryRun, model: r.model,
  };
}

export async function listApprovals(db: DB) {
  const [pending, decided] = await Promise.all([
    db.select().from(schema.approvals).where(eq(schema.approvals.status, "pending")).orderBy(asc(schema.approvals.createdAt)),
    db.select().from(schema.approvals).where(ne(schema.approvals.status, "pending")).orderBy(desc(schema.approvals.createdAt)).limit(30),
  ]);
  const orderIds = [...pending, ...decided]
    .map((a) => (a.kind === "refund" ? (a.details as { orderId?: string }).orderId : undefined))
    .filter((x): x is string => !!x);
  const orders = orderIds.length
    ? await db.select().from(schema.orders).where(inArray(schema.orders.id, [...new Set(orderIds)]))
    : [];
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const view = (a: typeof schema.approvals.$inferSelect) => {
    const d = a.details as { vendor?: string; reason?: string; orderId?: string };
    const o = d.orderId ? orderById.get(d.orderId) : undefined;
    return {
      id: a.id, agentId: a.agentId, runId: a.runId, kind: a.kind, amountUsd: microsToUsd(a.amountMicros), status: a.status,
      vendor: d.vendor ?? null, reason: d.reason ?? null,
      order: o ? { id: o.id, providerOrderId: o.providerOrderId, amountUsd: microsToUsd(o.amountMicros), refundedUsd: microsToUsd(o.refundedMicros), customerEmail: o.customerEmail } : null,
      decisionNote: a.decisionNote, result: a.result, createdAt: a.createdAt.toISOString(), decidedAt: a.decidedAt?.toISOString() ?? null,
    };
  };
  return { pending: pending.map(view), decided: decided.map(view) };
}

export async function listPostDrafts(db: DB) {
  const [pending, decided] = await Promise.all([
    db.select().from(schema.postDrafts).where(eq(schema.postDrafts.status, "pending")).orderBy(asc(schema.postDrafts.createdAt)),
    db.select().from(schema.postDrafts).where(ne(schema.postDrafts.status, "pending")).orderBy(desc(schema.postDrafts.decidedAt)).limit(30),
  ]);
  const view = (p: typeof schema.postDrafts.$inferSelect) => ({
    id: p.id, agentId: p.agentId, runId: p.runId, parts: p.editedParts ?? p.parts, originalParts: p.parts,
    edited: !!p.editedParts, note: p.note, status: p.status,
    createdAt: p.createdAt.toISOString(), decidedAt: p.decidedAt?.toISOString() ?? null,
  });
  return { pending: pending.map(view), decided: decided.map(view) };
}

/** Approve (optionally with edits) or reject a post draft. Approved = ready to post by hand; nothing is posted. */
export async function decidePostDraft(db: DB, id: string, d: { approve: boolean; parts?: string[] }) {
  const parts = d.parts?.map((p) => p.trim()).filter(Boolean);
  if (d.approve && d.parts && !parts?.length) throw new Error("A post needs at least one non-empty part");
  const [current] = await db.select().from(schema.postDrafts).where(eq(schema.postDrafts.id, id));
  if (!current) throw new Error(`Unknown draft ${id}`);
  const edited = parts && JSON.stringify(parts) !== JSON.stringify(current.parts) ? parts : null;
  const [row] = await db
    .update(schema.postDrafts)
    .set({ status: d.approve ? "approved" : "rejected", editedParts: edited, decidedAt: new Date() })
    .where(and(eq(schema.postDrafts.id, id), eq(schema.postDrafts.status, "pending")))
    .returning();
  if (!row) throw new Error(`Draft ${id} was already decided`);
  return row;
}

export async function listRuns(db: DB, opts: { agentId?: string; before?: Date; limit?: number } = {}) {
  const limit = opts.limit ?? 50;
  const rows = await db
    .select()
    .from(schema.runs)
    .where(and(
      opts.agentId ? eq(schema.runs.agentId, opts.agentId) : undefined,
      opts.before ? lt(schema.runs.startedAt, opts.before) : undefined,
    ))
    .orderBy(desc(schema.runs.startedAt))
    .limit(limit + 1);
  return { runs: rows.slice(0, limit).map(runRow), more: rows.length > limit };
}

export interface TranscriptStep {
  step: number;
  stats: { promptTokens: number; cachedTokens: number; completionTokens: number; costUsd: number; latencyMs: number; servedModel: string | null } | null;
  text: string | null;
  tools: { id: string; name: string; input: unknown; output: unknown; isError: boolean | null; durationMs: number | null }[];
}

/** A run as structured data for the admin transcript view (rendered with React, so all text is escaped). */
export async function getRunDetail(db: DB, runId: string) {
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run) return null;
  const [msgs, calls, tools] = await Promise.all([
    db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.id)),
    db.select().from(schema.modelCalls).where(eq(schema.modelCalls.runId, runId)).orderBy(asc(schema.modelCalls.id)),
    db.select().from(schema.toolCalls).where(eq(schema.toolCalls.runId, runId)).orderBy(asc(schema.toolCalls.id)),
  ]);
  const toolById = new Map(tools.map((t) => [t.toolCallId, t]));
  const okCalls = calls.filter((c) => !c.error);
  const parseArgs = (s: string) => { try { return JSON.parse(s); } catch { return s; } };

  let trigger: string | null = null;
  const steps: TranscriptStep[] = [];
  for (const row of msgs) {
    const m = row.message as ChatMessage;
    if (m.role === "user" && trigger === null) trigger = String(m.content);
    if (m.role !== "assistant") continue;
    const c = okCalls[steps.length];
    steps.push({
      step: steps.length + 1,
      stats: c ? {
        promptTokens: c.promptTokens, cachedTokens: c.cachedTokens, completionTokens: c.completionTokens,
        costUsd: microsToUsd(c.costMicros), latencyMs: c.latencyMs, servedModel: c.servedModel,
      } : null,
      text: typeof m.content === "string" && m.content.trim() ? m.content.trim() : null,
      tools: (m.tool_calls ?? []).filter((tc) => tc.type === "function").map((tc) => {
        const t = toolById.get(tc.id);
        return {
          id: tc.id, name: tc.function.name, input: t?.input ?? parseArgs(tc.function.arguments),
          output: t?.output ?? null, isError: t ? t.isError : null, durationMs: t?.durationMs ?? null,
        };
      }),
    });
  }
  return {
    run: {
      ...runRow(run), error: run.error, promptTokens: run.promptTokens, completionTokens: run.completionTokens,
      triggerPayload: run.triggerPayload,
    },
    trigger,
    steps,
    failedCalls: calls.filter((c) => c.error).map((c) => ({ step: c.step, error: c.error!, at: c.createdAt.toISOString() })),
  };
}
