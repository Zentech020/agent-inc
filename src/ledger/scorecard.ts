import type { AgentConfig } from "../config/schema";
import type { DB } from "../db/client";
import { microsToUsd } from "../lib/money";
import { budgetStatus, ledgerTotals, openReminders, type Totals } from "./ledger";

const usd = (m: number) => Math.round(microsToUsd(m) * 10_000) / 10_000;
const totalsUsd = (t: Totals) => ({
  revenue: usd(t.revenue),
  refunds: usd(t.refunds),
  spend: usd(t.spend),
  tokenCost: usd(t.tokenCost),
  adjustments: usd(t.adjustments),
  margin: usd(t.margin),
});

export type Scorecard = Awaited<ReturnType<typeof getScorecard>>;

/** Scorecard in USD, computed only from our own ledger. */
export async function getScorecard(db: DB, cfg: AgentConfig, now: Date, tz: string) {
  const b = await budgetStatus(db, cfg, now, tz);
  const [week, allTime, reminders] = await Promise.all([
    ledgerTotals(db, cfg.id, b.week),
    ledgerTotals(db, cfg.id),
    openReminders(db, cfg.id),
  ]);
  return {
    currency: "USD",
    asOf: now.toISOString(),
    week: { start: b.week.start.toISOString(), end: b.week.end.toISOString(), ...totalsUsd(week) },
    allTime: totalsUsd(allTime),
    budgetsLeftThisWeek: {
      tokens: { budget: usd(b.token.budget), used: usd(b.token.used), left: usd(b.token.left) },
      spending: { budget: usd(b.spend.budget), used: usd(b.spend.used), left: usd(b.spend.left) },
    },
    openReminders: reminders.map((r) => ({ id: r.id, dueAt: r.dueAt.toISOString(), note: r.note })),
  };
}
