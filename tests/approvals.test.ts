import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideApproval, requestRefund, requestSpend } from "../src/approvals/approvals";
import { recordRefundTotal, recordSale } from "../src/commerce/orders";
import { schema, type DbHandle } from "../src/db/client";
import { budgetStatus, ledgerTotals, recordLedger } from "../src/ledger/ledger";
import { usdToMicros } from "../src/lib/money";
import { ToolError } from "../src/tools/types";
import { testConfig, testDb, testPolicy, testServices, toolCtx, TZ } from "./helpers";

let h: DbHandle;
beforeEach(async () => { h = await testDb(); });
afterEach(async () => { await h.close(); });

const NOW = new Date("2026-12-11T20:00:00Z");

async function actx(over: { spendBudget?: number } = {}) {
  const t = await toolCtx(h, { config: testConfig({ weeklySpendBudgetUsd: over.spendBudget ?? 20 }) });
  return { ...t, ctx: { db: h.db, services: t.services, policy: testPolicy, config: t.config, agentId: "test", now: NOW, tz: TZ } };
}

const expectToolError = async (p: Promise<unknown>, code: string) => {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ToolError);
  expect((err as ToolError).code).toBe(code);
};

describe("request_spend", () => {
  it("auto-approves under $5 within budget and books it in the ledger", async () => {
    const { ctx, services } = await actx();
    const r = await requestSpend(ctx, { amountUsd: 4.99, vendor: "Canva", reason: "cover image" });
    expect(r.status).toBe("auto_approved");
    const t = await ledgerTotals(h.db, "test");
    expect(t.spend).toBe(usdToMicros(4.99));
    expect(services.notifier.messages).toHaveLength(0);
  });

  it("sends exactly $5 for approval (threshold is strictly below)", async () => {
    const { ctx, services } = await actx();
    const r = await requestSpend(ctx, { amountUsd: 5, vendor: "Ads", reason: "test campaign" });
    expect(r.status).toBe("pending");
    expect((await ledgerTotals(h.db, "test")).spend).toBe(0);
    expect(services.notifier.messages[0]!.text).toContain("$5.00");
  });

  it("reserves pending requests against the budget", async () => {
    const { ctx } = await actx({ spendBudget: 10 });
    await requestSpend(ctx, { amountUsd: 8, vendor: "A", reason: "pending one" });
    const b = await budgetStatus(h.db, ctx.config, NOW, TZ);
    expect(b.spend).toMatchObject({ used: 0, pending: usdToMicros(8), left: usdToMicros(2) });
    await expectToolError(requestSpend(ctx, { amountUsd: 3, vendor: "B", reason: "too much now" }), "budget_exceeded");
    // Small amount still fits in what's left
    expect((await requestSpend(ctx, { amountUsd: 2, vendor: "C", reason: "fits exactly" })).status).toBe("auto_approved");
  });

  it("refuses anything over the remaining weekly budget, even if small", async () => {
    const { ctx } = await actx({ spendBudget: 5 });
    await recordLedger(h.db, { agentId: "test", type: "spend", amountMicros: usdToMicros(4.5), description: "x", occurredAt: NOW });
    await expectToolError(requestSpend(ctx, { amountUsd: 1, vendor: "X", reason: "over budget" }), "budget_exceeded");
    expect(await h.db.select().from(schema.approvals)).toHaveLength(0);
  });

  it("only counts this week's spend", async () => {
    const { ctx } = await actx({ spendBudget: 5 });
    await recordLedger(h.db, { agentId: "test", type: "spend", amountMicros: usdToMicros(5), description: "last week", occurredAt: new Date("2026-12-05T12:00:00Z") });
    expect((await requestSpend(ctx, { amountUsd: 4, vendor: "X", reason: "new week" })).status).toBe("auto_approved");
  });

  it("operator approval books the spend; rejection releases the reservation", async () => {
    const { ctx, services } = await actx({ spendBudget: 20 });
    const a = await requestSpend(ctx, { amountUsd: 12, vendor: "Ads", reason: "campaign" });
    const b1 = await requestSpend(ctx, { amountUsd: 6, vendor: "Tool", reason: "subscription" });
    const approved = await decideApproval(h.db, services, a.id, { approve: true, note: "go" });
    expect(approved.status).toBe("approved");
    const rejected = await decideApproval(h.db, services, b1.id, { approve: false, note: "no" });
    expect(rejected.status).toBe("rejected");
    const b = await budgetStatus(h.db, ctx.config, NOW, TZ);
    expect(b.spend).toMatchObject({ used: usdToMicros(12), pending: 0, left: usdToMicros(8) });
    await expect(decideApproval(h.db, services, a.id, { approve: true })).rejects.toThrow(/already approved/);
  });

  it("approving twice books the spend once (ledger ref is idempotent)", async () => {
    const { ctx, services } = await actx();
    const a = await requestSpend(ctx, { amountUsd: 7, vendor: "X", reason: "double click" });
    const results = await Promise.allSettled([
      decideApproval(h.db, services, a.id, { approve: true }),
      decideApproval(h.db, services, a.id, { approve: true }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await ledgerTotals(h.db, "test")).spend).toBe(usdToMicros(7));
  });
});

describe("refund", () => {
  async function sale(amountUsd: number, ref = "ord_1") {
    return recordSale(h.db, { agentId: "test", provider: "mock", providerOrderId: ref, amountMicros: usdToMicros(amountUsd), occurredAt: NOW });
  }

  it("refunds up to $10 immediately", async () => {
    const { ctx, services } = await actx();
    const { orderId } = await sale(25);
    const r = await requestRefund(ctx, { orderId, amountUsd: 10, reason: "unhappy" });
    expect(r.status).toBe("auto_approved");
    expect(services.commerce.calls.find((c) => c.op === "refund")).toBeTruthy();
    const t = await ledgerTotals(h.db, "test");
    expect(t).toMatchObject({ revenue: usdToMicros(25), refunds: usdToMicros(10) });
  });

  it("needs approval above $10, and executes on approval", async () => {
    const { ctx, services } = await actx();
    const { orderId } = await sale(25);
    const r = await requestRefund(ctx, { orderId, amountUsd: 10.01, reason: "bad file" });
    expect(r.status).toBe("pending");
    expect(services.commerce.calls).toHaveLength(0);
    const decided = await decideApproval(h.db, services, r.id, { approve: true });
    expect(decided.status).toBe("approved");
    expect((await ledgerTotals(h.db, "test")).refunds).toBe(usdToMicros(10.01));
  });

  it("can't refund more than what's left, counting pending refunds", async () => {
    const { ctx } = await actx();
    const { orderId } = await sale(30);
    await requestRefund(ctx, { orderId, amountUsd: 20, reason: "pending" });
    await expectToolError(requestRefund(ctx, { orderId, amountUsd: 10.5, reason: "too much" }), "exceeds_order");
    expect((await requestRefund(ctx, { orderId, amountUsd: 10, reason: "rest" })).status).toBe("auto_approved");
  });

  it("can't refund another agent's order", async () => {
    const other = await toolCtx(h, { config: testConfig({ id: "other" }) });
    void other;
    const { orderId } = await recordSale(h.db, { agentId: "other", provider: "mock", providerOrderId: "x", amountMicros: usdToMicros(5) });
    const { ctx } = await actx();
    await expectToolError(requestRefund(ctx, { orderId, amountUsd: 1, reason: "not mine" }), "not_found");
  });

  it("marks the approval failed if the provider refund fails", async () => {
    const { ctx, services } = await actx();
    const { orderId } = await sale(50);
    const r = await requestRefund(ctx, { orderId, amountUsd: 40, reason: "x" });
    services.commerce.refund = async () => { throw new Error("provider down"); };
    const decided = await decideApproval(h.db, services, r.id, { approve: true });
    expect(decided.status).toBe("failed");
    expect((await ledgerTotals(h.db, "test")).refunds).toBe(0);
  });
});

describe("orders and ledger idempotency", () => {
  it("webhook retries don't double-count sales", async () => {
    await toolCtx(h);
    const a = await recordSale(h.db, { agentId: "test", provider: "mock", providerOrderId: "o1", amountMicros: usdToMicros(9) });
    const b = await recordSale(h.db, { agentId: "test", provider: "mock", providerOrderId: "o1", amountMicros: usdToMicros(9) });
    expect(a.orderId).toBe(b.orderId);
    expect(b.isNew).toBe(false);
    expect((await ledgerTotals(h.db, "test")).revenue).toBe(usdToMicros(9));
  });

  it("refund reported by tool and webhook is counted once", async () => {
    await toolCtx(h);
    const { orderId } = await recordSale(h.db, { agentId: "test", provider: "mock", providerOrderId: "o2", amountMicros: usdToMicros(20) });
    expect(await recordRefundTotal(h.db, orderId, usdToMicros(5))).toBe(usdToMicros(5));
    expect(await recordRefundTotal(h.db, orderId, usdToMicros(5))).toBe(0); // webhook echo
    expect(await recordRefundTotal(h.db, orderId, usdToMicros(8))).toBe(usdToMicros(3)); // second partial refund
    const [o] = await h.db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    expect(o!.refundedMicros).toBe(usdToMicros(8));
    expect((await ledgerTotals(h.db, "test")).refunds).toBe(usdToMicros(8));
  });
});

void testServices;
