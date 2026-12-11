import { and, desc, eq } from "drizzle-orm";
import { recentOrders } from "../commerce/orders";
import type { AgentConfig } from "../config/schema";
import { schema, type DB } from "../db/client";
import { unreadCount } from "../email/inbox";
import { microsToUsd } from "../lib/money";
import { budgetStatus, ledgerTotals, openReminders, type Totals } from "./ledger";

const usd = (m: number) => Math.round(microsToUsd(m) * 10_000) / 10_000;
const totalsUsd = (t: Totals) => ({
  revenue: usd(t.revenue),
  refunds: usd(t.refunds),
  spend: usd(t.spend),
  tokenCost: usd(t.tokenCost),
  toolCost: usd(t.toolCost),
  adjustments: usd(t.adjustments),
  margin: usd(t.margin),
});

export type Scorecard = Awaited<ReturnType<typeof getScorecard>>;

/** Scorecard in USD, computed only from our own ledger. */
export async function getScorecard(db: DB, cfg: AgentConfig, now: Date, tz: string) {
  const b = await budgetStatus(db, cfg, now, tz);
  const [week, allTime, reminders, products, orders, unread, pending] = await Promise.all([
    ledgerTotals(db, cfg.id, b.week),
    ledgerTotals(db, cfg.id),
    openReminders(db, cfg.id),
    db.select().from(schema.products)
      .where(and(eq(schema.products.agentId, cfg.id), eq(schema.products.status, "active")))
      .orderBy(desc(schema.products.createdAt)),
    recentOrders(db, cfg.id, 10),
    unreadCount(db, cfg.id),
    db.select().from(schema.approvals)
      .where(and(eq(schema.approvals.agentId, cfg.id), eq(schema.approvals.status, "pending")))
      .orderBy(desc(schema.approvals.createdAt)),
  ]);
  return {
    currency: "USD",
    asOf: now.toISOString(),
    week: { start: b.week.start.toISOString(), end: b.week.end.toISOString(), ...totalsUsd(week) },
    allTime: totalsUsd(allTime),
    budgetsLeftThisWeek: {
      tokens: { budget: usd(b.token.budget), used: usd(b.token.used), left: usd(b.token.left) },
      spending: { budget: usd(b.spend.budget), used: usd(b.spend.used), pendingApproval: usd(b.spend.pending), left: usd(b.spend.left) },
    },
    openReminders: reminders.map((r) => ({ id: r.id, dueAt: r.dueAt.toISOString(), note: r.note })),
    activeProducts: products.map((p) => ({ id: p.id, name: p.name, priceUsd: usd(p.priceMicros), checkoutUrl: p.checkoutUrl })),
    recentOrders: orders.map((o) => ({
      id: o.id, productId: o.productId, amountUsd: usd(o.amountMicros), refundedUsd: usd(o.refundedMicros), date: o.createdAt.toISOString(),
    })),
    unreadEmails: unread,
    pendingApprovals: pending.map((a) => ({ id: a.id, kind: a.kind, amountUsd: usd(a.amountMicros), details: a.details })),
  };
}
