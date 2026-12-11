import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import type { AgentConfig } from "../config/schema";
import { schema, type DB } from "../db/client";
import type { LedgerType } from "../db/schema";
import { usdToMicros } from "../lib/money";
import { weekRange } from "../lib/week";

export interface LedgerInput {
  agentId: string;
  type: LedgerType;
  amountMicros: number;
  description: string;
  ref?: string;
  runId?: string;
  meta?: unknown;
  occurredAt?: Date;
}

/** Insert a ledger entry. Entries with a `ref` are idempotent per type (webhook retries are safe). */
export async function recordLedger(db: DB, e: LedgerInput): Promise<boolean> {
  if (e.type !== "adjustment" && e.amountMicros < 0) throw new Error("Ledger amounts must be positive");
  const rows = await db
    .insert(schema.ledgerEntries)
    .values({ ...e, occurredAt: e.occurredAt ?? new Date() })
    .onConflictDoNothing()
    .returning({ id: schema.ledgerEntries.id });
  return rows.length > 0;
}

export interface Totals {
  revenue: number;
  refunds: number;
  spend: number;
  tokenCost: number;
  toolCost: number;
  adjustments: number;
  /** revenue - refunds - spend - tokenCost - toolCost + adjustments */
  margin: number;
}

export async function ledgerTotals(db: DB, agentId: string, range?: { start: Date; end: Date }): Promise<Totals> {
  const where = range
    ? and(
        eq(schema.ledgerEntries.agentId, agentId),
        gte(schema.ledgerEntries.occurredAt, range.start),
        lt(schema.ledgerEntries.occurredAt, range.end),
      )
    : eq(schema.ledgerEntries.agentId, agentId);
  const rows = await db
    .select({ type: schema.ledgerEntries.type, total: sql<string>`coalesce(sum(${schema.ledgerEntries.amountMicros}), 0)` })
    .from(schema.ledgerEntries)
    .where(where)
    .groupBy(schema.ledgerEntries.type);
  const by = Object.fromEntries(rows.map((r) => [r.type, Number(r.total)])) as Partial<Record<LedgerType, number>>;
  const t = {
    revenue: by.sale ?? 0,
    refunds: by.refund ?? 0,
    spend: by.spend ?? 0,
    tokenCost: by.token_cost ?? 0,
    toolCost: by.tool_cost ?? 0,
    adjustments: by.adjustment ?? 0,
  };
  return { ...t, margin: t.revenue - t.refunds - t.spend - t.tokenCost - t.toolCost + t.adjustments };
}

export interface BudgetStatus {
  week: { start: Date; end: Date };
  /** Compute budget: model tokens + metered tools. */
  token: { budget: number; used: number; left: number };
  /** `pending` = spend requests awaiting approval; they are reserved and reduce `left`. */
  spend: { budget: number; used: number; pending: number; left: number };
}

/** All values in micro-dollars. */
export async function budgetStatus(db: DB, cfg: AgentConfig, now: Date, tz: string): Promise<BudgetStatus> {
  const week = weekRange(now, tz);
  const [t, pending] = await Promise.all([ledgerTotals(db, cfg.id, week), pendingSpendMicros(db, cfg.id)]);
  const tokenBudget = usdToMicros(cfg.weeklyTokenBudgetUsd);
  const spendBudget = usdToMicros(cfg.weeklySpendBudgetUsd);
  const computeUsed = t.tokenCost + t.toolCost;
  return {
    week,
    token: { budget: tokenBudget, used: computeUsed, left: tokenBudget - computeUsed },
    spend: { budget: spendBudget, used: t.spend, pending, left: spendBudget - t.spend - pending },
  };
}

export async function pendingSpendMicros(db: DB, agentId: string): Promise<number> {
  const [r] = await db
    .select({ total: sql<string>`coalesce(sum(${schema.approvals.amountMicros}), 0)` })
    .from(schema.approvals)
    .where(and(eq(schema.approvals.agentId, agentId), eq(schema.approvals.kind, "spend"), eq(schema.approvals.status, "pending")));
  return Number(r?.total ?? 0);
}

export async function openReminders(db: DB, agentId: string) {
  return db
    .select({ id: schema.reminders.id, dueAt: schema.reminders.dueAt, note: schema.reminders.note })
    .from(schema.reminders)
    .where(and(eq(schema.reminders.agentId, agentId), eq(schema.reminders.status, "pending")))
    .orderBy(asc(schema.reminders.dueAt));
}
