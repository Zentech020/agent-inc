import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireAgentLock } from "../src/agent/lock";
import { runAgent } from "../src/agent/loop";
import { ensureAgent, resolveAgentConfig, setAgentKill, setBudgetOverride } from "../src/agent/state";
import { agentConfigs } from "../src/config";
import { schema, type DbHandle } from "../src/db/client";
import { handleInboundEmail, handleOrderPaid } from "../src/events/handlers";
import { MemoryPublisher } from "../src/events/publisher";
import { budgetStatus, recordLedger } from "../src/ledger/ledger";
import { usdToMicros } from "../src/lib/money";
import { demoProvider } from "../src/llm/demoScript";
import { decidePostDraft, getAdminOverview, getRunDetail, listPostDrafts } from "../src/web/admin";
import { checkPassword, createSession, SESSION_TTL_MS, adminPassword, verifySession } from "../src/web/auth";
import { publicText } from "../src/web/publicText";
import { getActivityFeed, getLeaderboard, getProfitSeries, getShop } from "../src/web/queries";
import { fixedClock, testDb, testServices, TZ } from "./helpers";

let h: DbHandle;
beforeEach(async () => {
  h = await testDb();
  for (const c of agentConfigs) await ensureAgent(h.db, c);
});
afterEach(async () => { await h.close(); });

const [A, B, C] = agentConfigs.map((c) => c.id) as [string, string, string];

async function demoRun(agentId: string) {
  return runAgent(agentId, { type: "nightly" }, {
    db: h.db, provider: demoProvider(), dryRun: true, clock: fixedClock("2026-12-11T20:00:00Z"), tz: TZ,
    publicBaseUrl: "http://x", services: testServices(),
  });
}

describe("publicText", () => {
  it("hides email addresses and truncates", () => {
    expect(publicText("Replied to jane.doe+x@example.co.uk about it")).toBe("Replied to [email] about it");
    expect(publicText("a".repeat(20), 10)).toBe(`${"a".repeat(9)}…`);
    expect(publicText(null)).toBe("");
  });
});

describe("admin auth", () => {
  const pw = "correct horse battery";
  it("accepts a fresh session and rejects tampered, expired or re-keyed ones", async () => {
    const t = await createSession(pw, 1_000);
    expect(await verifySession(t, pw, 2_000)).toBe(true);
    expect(await verifySession(t, pw, 1_000 + SESSION_TTL_MS + 1)).toBe(false);
    expect(await verifySession(t, "another password!", 2_000)).toBe(false);
    const [exp, sig] = t.split(".");
    expect(await verifySession(`${Number(exp) + 1}.${sig}`, pw, 2_000)).toBe(false);
    expect(await verifySession(`${exp}.${sig!.replace(/.$/, sig!.endsWith("0") ? "1" : "0")}`, pw, 2_000)).toBe(false);
    expect(await verifySession(undefined, pw)).toBe(false);
    expect(await verifySession(t, null, 2_000)).toBe(false);
  });
  it("checks the password and requires 12+ characters", async () => {
    expect(await checkPassword(pw, pw)).toBe(true);
    expect(await checkPassword("nope", pw)).toBe(false);
    expect(await checkPassword(pw, null)).toBe(false);
    expect(adminPassword({ ADMIN_PASSWORD: "short" })).toBeNull();
    expect(adminPassword({})).toBeNull();
    expect(adminPassword({ ADMIN_PASSWORD: pw })).toBe(pw);
  });
});

describe("budget overrides", () => {
  it("override and reset the weekly budgets set in config", async () => {
    const base = agentConfigs[0]!;
    await setBudgetOverride(h.db, base.id, { tokenUsd: 2.5, spendUsd: 0 });
    const cfg = await resolveAgentConfig(h.db, base.id);
    expect(cfg.weeklyTokenBudgetUsd).toBe(2.5);
    expect(cfg.weeklySpendBudgetUsd).toBe(0);
    const b = await budgetStatus(h.db, cfg, new Date(), TZ);
    expect(b.token.budget).toBe(usdToMicros(2.5));
    await setBudgetOverride(h.db, base.id, { tokenUsd: null, spendUsd: null });
    expect((await resolveAgentConfig(h.db, base.id)).weeklyTokenBudgetUsd).toBe(base.weeklyTokenBudgetUsd);
  });

  it("the loop uses the overridden budget", async () => {
    await setBudgetOverride(h.db, A, { tokenUsd: 0 });
    const r = await demoRun(A);
    expect(r.status).toBe("skipped");
  });
});

describe("live page data", () => {
  it("ranks by all-time profit, with fixed color slots and status", async () => {
    await recordLedger(h.db, { agentId: B, type: "sale", amountMicros: usdToMicros(20), description: "x", ref: "s1" });
    await recordLedger(h.db, { agentId: A, type: "token_cost", amountMicros: usdToMicros(1), description: "x", ref: "t1" });
    await setAgentKill(h.db, C, true);
    await acquireAgentLock(h.db, A, "test");
    const board = await getLeaderboard(h.db);
    expect(board.map((r) => r.id)).toEqual([B, C, A]);
    expect(board.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(board.find((r) => r.id === B)!.slot).toBe(1);
    expect(board.find((r) => r.id === A)!.status).toBe("running");
    expect(board.find((r) => r.id === C)!.status).toBe("paused");
    expect(board.find((r) => r.id === B)!.allTime.profit).toBe(20);
  });

  it("builds cumulative profit series per agent", async () => {
    const now = new Date();
    const t0 = new Date(now.getTime() - 3 * 3_600_000);
    await recordLedger(h.db, { agentId: A, type: "token_cost", amountMicros: usdToMicros(1), description: "x", ref: "a", occurredAt: t0 });
    await recordLedger(h.db, { agentId: A, type: "sale", amountMicros: usdToMicros(5), description: "x", ref: "b", occurredAt: new Date(t0.getTime() + 3_600_000) });
    const s = await getProfitSeries(h.db, now);
    expect(s.bucket).toBe("hour");
    const a = s.agents.find((x) => x.id === A)!;
    expect(a.values[0]).toBe(0);
    expect(a.values[a.values.length - 1]).toBe(4);
    expect(Math.min(...a.values)).toBe(-1);
    expect(s.agents.find((x) => x.id === B)!.values.every((v) => v === 0)).toBe(true);
    expect(a.values).toHaveLength(s.times.length);
  });

  it("feed shows what agents did without buyer details or email contents", async () => {
    const run = await demoRun(A);
    expect(run.status).toBe("completed");
    const [p] = await h.db.select().from(schema.products).where(eq(schema.products.agentId, A));
    const pub = new MemoryPublisher();
    await handleOrderPaid(h.db, pub, {
      agentId: A, provider: "mock", providerOrderId: "o1", productId: p!.id, customerEmail: "buyer@secret.com", amountMicros: usdToMicros(9),
    });
    await handleInboundEmail(h.db, pub, { agentId: A, from: "fan@secret.com", to: "a@x", subject: "SECRET SUBJECT", text: "SECRET BODY" });
    await h.db.insert(schema.logNotes).values({ agentId: A, text: "Emailed buyer@secret.com back" });

    const feed = await getActivityFeed(h.db);
    const blob = JSON.stringify(feed);
    expect(blob).not.toMatch(/secret\.com|SECRET/);
    const kinds = new Set(feed.map((f) => f.kind));
    for (const k of ["run", "note", "sale", "product", "shop", "email"]) expect(kinds).toContain(k);
    expect(feed.find((f) => f.kind === "sale")!.text).toContain(p!.name);
    expect(feed.map((f) => f.at)).toEqual([...feed.map((f) => f.at)].sort().reverse());
    expect(await getActivityFeed(h.db, { agentId: B })).toEqual([]);
  });
});

describe("shop data", () => {
  it("returns the agent's page and active products, featured first", async () => {
    expect(await getShop(h.db, "nobody")).toBeNull();
    const empty = await getShop(h.db, A);
    expect(empty!.page).toBeNull();
    await demoRun(A);
    const shop = await getShop(h.db, A);
    expect(shop!.page?.headline).toBeTruthy();
    expect(shop!.products.length).toBeGreaterThan(0);
    await h.db.update(schema.products).set({ checkoutUrl: "javascript:alert(1)" });
    expect((await getShop(h.db, A))!.products.every((p) => p.checkoutUrl === null)).toBe(true);
  });
});

describe("admin data", () => {
  it("overview, run transcript and post draft decisions", async () => {
    const run = await demoRun(A);
    const o = await getAdminOverview(h.db);
    expect(o.globalKill).toBe(false);
    const a = o.agents.find((x) => x.id === A)!;
    expect(a.recentRuns[0]!.id).toBe(run.runId);
    expect(a.hasPendingPost).toBe(true);

    const d = await getRunDetail(h.db, run.runId);
    expect(d!.trigger).toBeTruthy();
    expect(d!.steps.length).toBe(run.steps);
    expect(d!.steps.flatMap((s) => s.tools.map((t) => t.name))).toContain("end_run");
    expect(await getRunDetail(h.db, "00000000-0000-0000-0000-000000000000")).toBeNull();

    const { pending } = await listPostDrafts(h.db);
    const draft = pending[0]!;
    await decidePostDraft(h.db, draft.id, { approve: true, parts: ["  Edited post  "] });
    await expect(decidePostDraft(h.db, draft.id, { approve: false })).rejects.toThrow(/already decided/);
    const after = await listPostDrafts(h.db);
    expect(after.pending).toHaveLength(0);
    expect(after.decided[0]!.parts).toEqual(["Edited post"]);
    expect(after.decided[0]!.originalParts).toEqual(draft.originalParts);
    expect(after.decided[0]!.edited).toBe(true);
  });
});
