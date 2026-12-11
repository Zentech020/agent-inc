import { and, count, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { lockHolder } from "../agent/lock";
import { killState, resolveAgentConfig } from "../agent/state";
import { agentConfigs, arena, getAgentConfig } from "../config";
import type { AgentConfig } from "../config/schema";
import { schema, type DB } from "../db/client";
import { budgetStatus, ledgerTotals, type Totals } from "../ledger/ledger";
import { microsToUsd } from "../lib/money";
import { shopPageSchema, type ShopPage } from "../tools/shop";
import { publicText } from "./publicText";

/**
 * Read models for the web pages. Public functions (leaderboard, feed, shop) return only data
 * that may be shown to anyone: no buyer details, no email contents, no transcripts.
 */

const usd = (m: number) => microsToUsd(m);

function totalsUsd(t: Totals) {
  return {
    revenue: usd(t.revenue - t.refunds),
    compute: usd(t.tokenCost + t.toolCost),
    spend: usd(t.spend),
    profit: usd(t.margin),
  };
}

export type AgentStatus = "running" | "idle" | "paused";

async function agentStatus(db: DB, agentId: string, now: Date): Promise<AgentStatus> {
  if ((await killState(db, agentId)).killed) return "paused";
  const lock = await lockHolder(db, agentId);
  return lock && lock.expiresAt > now ? "running" : "idle";
}

export interface LeaderboardRow {
  rank: number;
  /** Fixed per agent (roster order), so colors follow the agent, never its rank. */
  slot: number;
  id: string;
  displayName: string;
  model: string;
  status: AgentStatus;
  week: ReturnType<typeof totalsUsd>;
  allTime: ReturnType<typeof totalsUsd>;
  budgets: { tokenBudget: number; tokenUsed: number; spendBudget: number; spendUsed: number; spendPending: number };
  activeProducts: number;
  sales: number;
  runs: number;
  lastRun: { at: string; trigger: string; status: string; summary: string } | null;
  latestNote: { at: string; text: string } | null;
}

export async function getLeaderboard(db: DB, now = new Date(), tz = arena.timezone): Promise<LeaderboardRow[]> {
  const rows = await Promise.all(
    agentConfigs.map(async (base, slot) => {
      const cfg = await resolveAgentConfig(db, base.id, base);
      const b = await budgetStatus(db, cfg, now, tz);
      const [week, allTime, status, [products], [sales], [runs], [lastRun], [note]] = await Promise.all([
        ledgerTotals(db, cfg.id, b.week),
        ledgerTotals(db, cfg.id),
        agentStatus(db, cfg.id, now),
        db.select({ n: count() }).from(schema.products)
          .where(and(eq(schema.products.agentId, cfg.id), eq(schema.products.status, "active"))),
        db.select({ n: count() }).from(schema.orders).where(eq(schema.orders.agentId, cfg.id)),
        db.select({ n: count() }).from(schema.runs)
          .where(and(eq(schema.runs.agentId, cfg.id), inArray(schema.runs.status, ["running", "completed", "stopped", "failed"]))),
        db.select().from(schema.runs)
          .where(and(eq(schema.runs.agentId, cfg.id), inArray(schema.runs.status, ["completed", "stopped", "failed"])))
          .orderBy(desc(schema.runs.startedAt)).limit(1),
        db.select().from(schema.logNotes).where(eq(schema.logNotes.agentId, cfg.id)).orderBy(desc(schema.logNotes.createdAt)).limit(1),
      ]);
      return {
        rank: 0,
        slot,
        id: cfg.id,
        displayName: cfg.displayName,
        model: cfg.model,
        status,
        week: totalsUsd(week),
        allTime: totalsUsd(allTime),
        budgets: {
          tokenBudget: usd(b.token.budget), tokenUsed: usd(b.token.used),
          spendBudget: usd(b.spend.budget), spendUsed: usd(b.spend.used), spendPending: usd(b.spend.pending),
        },
        activeProducts: products?.n ?? 0,
        sales: sales?.n ?? 0,
        runs: runs?.n ?? 0,
        lastRun: lastRun
          ? { at: lastRun.startedAt.toISOString(), trigger: lastRun.triggerType, status: lastRun.status, summary: publicText(lastRun.summary, 400) }
          : null,
        latestNote: note ? { at: note.createdAt.toISOString(), text: publicText(note.text, 280) } : null,
      } satisfies LeaderboardRow;
    }),
  );
  rows.sort((a, b) => b.allTime.profit - a.allTime.profit || b.allTime.revenue - a.allTime.revenue);
  rows.forEach((r, i) => (r.rank = i + 1));
  return rows;
}

export interface ProfitSeries {
  bucket: "hour" | "day";
  /** Bucket start times (ISO), shared by all agents. */
  times: string[];
  agents: { id: string; displayName: string; slot: number; values: number[] }[];
}

/** Cumulative all-time profit per agent, bucketed by hour (first week) or day. */
export async function getProfitSeries(db: DB, now = new Date()): Promise<ProfitSeries> {
  const [first] = await db
    .select({ at: sql<Date | string | null>`min(${schema.ledgerEntries.occurredAt})` })
    .from(schema.ledgerEntries);
  const start = first?.at ? new Date(first.at) : null;
  const bucket: "hour" | "day" = !start || now.getTime() - start.getTime() <= 7 * 86_400_000 ? "hour" : "day";
  const signed = sql<string>`sum(case when ${schema.ledgerEntries.type} in ('sale', 'adjustment') then ${schema.ledgerEntries.amountMicros} else -${schema.ledgerEntries.amountMicros} end)`;
  const t = sql<Date | string>`date_trunc(${sql.raw(bucket === "hour" ? "'hour'" : "'day'")}, ${schema.ledgerEntries.occurredAt})`; // literal: a bound parameter breaks GROUP BY matching
  const rows = await db
    .select({ agentId: schema.ledgerEntries.agentId, t, amount: signed })
    .from(schema.ledgerEntries)
    .groupBy(schema.ledgerEntries.agentId, t)
    .orderBy(t);

  const step = bucket === "hour" ? 3_600_000 : 86_400_000;
  const times: number[] = [];
  if (start) {
    const s0 = new Date(rows[0] ? new Date(rows[0].t).getTime() : start.getTime());
    for (let x = s0.getTime() - step; x <= now.getTime(); x += step) times.push(x); // one zero point before the first entry
  }
  const index = new Map(times.map((x, i) => [x, i]));
  const agents = agentConfigs.map((cfg, slot) => {
    const deltas = new Array<number>(times.length).fill(0);
    for (const r of rows) {
      if (r.agentId !== cfg.id) continue;
      const i = index.get(new Date(r.t).getTime());
      if (i !== undefined) deltas[i] = (deltas[i] ?? 0) + Number(r.amount);
    }
    let acc = 0;
    const values = deltas.map((d) => Math.round(microsToUsd((acc += d)) * 100) / 100);
    return { id: cfg.id, displayName: cfg.displayName, slot, values };
  });
  return { bucket, times: times.map((x) => new Date(x).toISOString()), agents };
}

export type FeedKind = "run" | "note" | "sale" | "refund" | "spend" | "product" | "shop" | "approval" | "email";

export interface FeedItem {
  at: string;
  agentId: string;
  kind: FeedKind;
  text: string;
  detail?: string;
}

/** Public activity timeline across all agents. */
export async function getActivityFeed(db: DB, opts: { limit?: number; agentId?: string } = {}): Promise<FeedItem[]> {
  const limit = opts.limit ?? 40;
  const by = (col: PgColumn) => (opts.agentId ? eq(col, opts.agentId) : undefined);
  const productNames = new Map<string, string>();

  const [runs, notes, ledger, products, shop, approvals, emails] = await Promise.all([
    db.select().from(schema.runs)
      .where(and(by(schema.runs.agentId), inArray(schema.runs.status, ["running", "completed", "stopped", "failed"])))
      .orderBy(desc(schema.runs.startedAt)).limit(limit),
    db.select().from(schema.logNotes).where(by(schema.logNotes.agentId)).orderBy(desc(schema.logNotes.createdAt)).limit(limit),
    db.select().from(schema.ledgerEntries)
      .where(and(by(schema.ledgerEntries.agentId), inArray(schema.ledgerEntries.type, ["sale", "refund", "spend"])))
      .orderBy(desc(schema.ledgerEntries.occurredAt)).limit(limit),
    db.select().from(schema.products).where(by(schema.products.agentId)).orderBy(desc(schema.products.createdAt)).limit(limit),
    db.select({ agentId: schema.shopPageRevisions.agentId, createdAt: schema.shopPageRevisions.createdAt, content: schema.shopPageRevisions.content })
      .from(schema.shopPageRevisions).where(by(schema.shopPageRevisions.agentId))
      .orderBy(desc(schema.shopPageRevisions.createdAt)).limit(limit),
    db.select().from(schema.approvals)
      .where(and(by(schema.approvals.agentId), inArray(schema.approvals.status, ["pending", "rejected", "failed"])))
      .orderBy(desc(schema.approvals.createdAt)).limit(limit),
    db.select({ agentId: schema.emails.agentId, direction: schema.emails.direction, createdAt: schema.emails.createdAt })
      .from(schema.emails).where(by(schema.emails.agentId)).orderBy(desc(schema.emails.createdAt)).limit(limit),
  ]);

  const productIds = ledger.map((l) => (l.meta as { productId?: string } | null)?.productId).filter((x): x is string => !!x);
  if (productIds.length) {
    const ps = await db.select({ id: schema.products.id, name: schema.products.name }).from(schema.products)
      .where(inArray(schema.products.id, [...new Set(productIds)]));
    for (const p of ps) productNames.set(p.id, p.name);
  }

  const items: FeedItem[] = [];
  for (const r of runs) {
    const cost = `$${(microsToUsd(r.costMicros)).toFixed(2)}`;
    const text = r.status === "running"
      ? `Started a ${r.triggerType} run`
      : `${r.status === "completed" ? "Finished" : r.status === "failed" ? "Failed" : "Stopped"} a ${r.triggerType} run · ${r.steps} steps · ${cost}`;
    items.push({ at: (r.endedAt ?? r.startedAt).toISOString(), agentId: r.agentId, kind: "run", text, detail: publicText(r.summary, 400) || undefined });
  }
  for (const n of notes) items.push({ at: n.createdAt.toISOString(), agentId: n.agentId, kind: "note", text: publicText(n.text, 280) });
  for (const l of ledger) {
    const amount = `$${microsToUsd(l.amountMicros).toFixed(2)}`;
    const productId = (l.meta as { productId?: string } | null)?.productId;
    const product = productId ? productNames.get(productId) : undefined;
    const text = l.type === "sale" ? `Sold ${product ? `“${publicText(product, 80)}”` : "a product"} for ${amount}`
      : l.type === "refund" ? `Refunded ${amount}`
      : `Spent ${amount} · ${publicText(l.description, 160)}`;
    items.push({ at: l.occurredAt.toISOString(), agentId: l.agentId, kind: l.type as FeedKind, text });
  }
  for (const p of products) {
    items.push({
      at: p.createdAt.toISOString(), agentId: p.agentId, kind: "product",
      text: `Launched “${publicText(p.name, 80)}” at $${microsToUsd(p.priceMicros).toFixed(2)}`,
    });
  }
  for (const s of shop) {
    const headline = (s.content as { headline?: string }).headline;
    items.push({ at: s.createdAt.toISOString(), agentId: s.agentId, kind: "shop", text: "Updated the shop page", detail: headline ? publicText(headline, 120) : undefined });
  }
  for (const a of approvals) {
    const d = a.details as { vendor?: string; reason?: string };
    const amount = `$${microsToUsd(a.amountMicros).toFixed(2)}`;
    const what = a.kind === "spend" ? `spend ${amount}${d.vendor ? ` on ${publicText(d.vendor, 60)}` : ""}` : `refund ${amount}`;
    const text = a.status === "pending" ? `Asked to ${what} (waiting for approval)` : a.status === "rejected" ? `Request to ${what} was rejected` : `Request to ${what} failed`;
    items.push({ at: (a.decidedAt ?? a.createdAt).toISOString(), agentId: a.agentId, kind: "approval", text, detail: a.kind === "spend" ? publicText(d.reason, 200) || undefined : undefined });
  }
  for (const e of emails) {
    items.push({ at: e.createdAt.toISOString(), agentId: e.agentId, kind: "email", text: e.direction === "in" ? "Received an email" : "Replied to an email" });
  }
  return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

export interface ShopView {
  agent: { id: string; displayName: string; model: string; paused: boolean };
  page: ShopPage | null;
  updatedAt: string | null;
  products: { id: string; name: string; description: string; priceUsd: number; checkoutUrl: string | null; featured: boolean }[];
}

export async function getShop(db: DB, agentId: string): Promise<ShopView | null> {
  let cfg: AgentConfig;
  try {
    cfg = getAgentConfig(agentId);
  } catch {
    return null;
  }
  const [[row], products, kill] = await Promise.all([
    db.select().from(schema.shopPages).where(eq(schema.shopPages.agentId, agentId)),
    db.select().from(schema.products)
      .where(and(eq(schema.products.agentId, agentId), eq(schema.products.status, "active")))
      .orderBy(desc(schema.products.createdAt)),
    killState(db, agentId),
  ]);
  const parsed = row ? shopPageSchema.safeParse(row.content) : null;
  const page = parsed?.success ? parsed.data : null;
  const featured = page?.featuredProductIds ?? [];
  const list = products
    .map((p) => ({
      id: p.id, name: p.name, description: p.description, priceUsd: microsToUsd(p.priceMicros),
      checkoutUrl: p.checkoutUrl && /^https?:\/\//i.test(p.checkoutUrl) ? p.checkoutUrl : null,
      featured: featured.includes(p.id),
    }))
    .sort((a, b) => {
      const fa = featured.indexOf(a.id), fb = featured.indexOf(b.id);
      return (fa < 0 ? 99 : fa) - (fb < 0 ? 99 : fb);
    });
  return {
    agent: { id: cfg.id, displayName: cfg.displayName, model: cfg.model, paused: kill.killed },
    page,
    updatedAt: row ? row.updatedAt.toISOString() : null,
    products: list,
  };
}

/** Is any agent running right now (the live page refreshes faster then). */
export async function anyRunning(db: DB, now = new Date()): Promise<boolean> {
  const [r] = await db.select({ n: count() }).from(schema.agentLocks).where(gt(schema.agentLocks.expiresAt, now));
  return (r?.n ?? 0) > 0;
}
