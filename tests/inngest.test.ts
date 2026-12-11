import { InngestTestEngine } from "@inngest/test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireAgentLock, lockHolder, releaseAgentLock, renewAgentLock } from "../src/agent/lock";
import { runAgent } from "../src/agent/loop";
import { ensureAgent } from "../src/agent/state";
import { getAgentConfig } from "../src/config";
import { schema, type DbHandle } from "../src/db/client";
import { decideAndWake, handleInboundEmail, handleOrderPaid, handleOrderRefunded, PublisherScheduler } from "../src/events/handlers";
import { MemoryPublisher } from "../src/events/publisher";
import { agentRun, businessEventWake, nightlyRuns, reminderWake } from "../src/inngest/functions";
import { usdToMicros } from "../src/lib/money";
import { MockProvider } from "../src/llm/mock";
import { setRuntime } from "../src/runtime";
import { createDefaultRegistry } from "../src/tools";
import { fixedClock, testConfig, testDb, testServices, toolCtx } from "./helpers";

let h: DbHandle;
beforeEach(async () => { h = await testDb(); });
afterEach(async () => { setRuntime(null); await h.close(); });

describe("agent lock", () => {
  it("is exclusive, renewable, and expires", async () => {
    await ensureAgent(h.db, testConfig());
    const t0 = new Date("2026-12-11T20:00:00Z");
    expect(await acquireAgentLock(h.db, "test", "a", t0)).toBe(true);
    expect(await acquireAgentLock(h.db, "test", "b", t0)).toBe(false);
    expect(await acquireAgentLock(h.db, "test", "a", t0)).toBe(true); // re-entrant for the owner
    expect(await renewAgentLock(h.db, "test", "b", t0)).toBe(false);
    // After the lease expires, someone else can take it.
    expect(await acquireAgentLock(h.db, "test", "b", new Date(t0.getTime() + 16 * 60_000))).toBe(true);
    expect(await renewAgentLock(h.db, "test", "a", t0)).toBe(false);
    await releaseAgentLock(h.db, "test", "a"); // not the owner: no-op
    expect((await lockHolder(h.db, "test"))?.owner).toBe("b");
    await releaseAgentLock(h.db, "test", "b");
    expect(await lockHolder(h.db, "test")).toBeNull();
  });

  it("refuses a local run while the agent is busy", async () => {
    await ensureAgent(h.db, testConfig());
    await acquireAgentLock(h.db, "test", "someone-else");
    await expect(runAgent("test", { type: "manual" }, {
      db: h.db, provider: MockProvider.fromTurns([]), dryRun: true, services: testServices(), config: testConfig(),
    })).rejects.toThrow(/already has a run in progress/);
  });
});

describe("event handlers", () => {
  it("records inbound email and publishes a business event", async () => {
    await ensureAgent(h.db, testConfig());
    const pub = new MemoryPublisher();
    await handleInboundEmail(h.db, pub, { agentId: "test", from: "a@b.com", to: "test@x", subject: "Hi", text: "Question" });
    expect(pub.events).toEqual([{ name: "arena/business.event", data: expect.objectContaining({ agentId: "test", kind: "email" }) }]);
  });

  it("wakes on a new sale only once, and on refunds only when something changed", async () => {
    await ensureAgent(h.db, testConfig());
    const pub = new MemoryPublisher();
    const sale = { agentId: "test", provider: "polar", providerOrderId: "o1", amountMicros: usdToMicros(9) };
    const { orderId } = await handleOrderPaid(h.db, pub, sale);
    await handleOrderPaid(h.db, pub, sale); // webhook retry
    await handleOrderRefunded(h.db, pub, { agentId: "test", orderId, totalRefundedMicros: usdToMicros(4) });
    await handleOrderRefunded(h.db, pub, { agentId: "test", orderId, totalRefundedMicros: usdToMicros(4) }); // retry
    expect(pub.events.map((e) => (e.data as { kind: string }).kind)).toEqual(["sale", "refund"]);
  });

  it("wakes the agent with the approval decision", async () => {
    const ctx = await toolCtx(h, { config: testConfig({ weeklySpendBudgetUsd: 20 }) });
    const reg = createDefaultRegistry();
    const req = await reg.execute("request_spend", JSON.stringify({ amountUsd: 7, vendor: "Ads", reason: "test ad" }), ctx);
    const pub = new MemoryPublisher();
    await decideAndWake(h.db, ctx.services, pub, (req.output as { id: string }).id, { approve: false, note: "not now" });
    expect(pub.events[0]).toMatchObject({
      name: "arena/agent.wake",
      data: { agentId: "test", trigger: { type: "approval", payload: { status: "rejected", decisionNote: "not now" } } },
    });
  });

  it("set_reminder schedules a delayed wake-up event", async () => {
    const pub = new MemoryPublisher();
    const services = testServices();
    (services as { scheduler: unknown }).scheduler = new PublisherScheduler(pub);
    const ctx = await toolCtx(h, { services });
    await createDefaultRegistry().execute("set_reminder", JSON.stringify({ at: "2026-12-12T09:00:00Z", note: "check sales" }), ctx);
    expect(pub.events[0]).toMatchObject({ name: "arena/reminder.scheduled", data: { agentId: "test", dueAt: "2026-12-12T09:00:00.000Z" } });
  });
});

/** Point the Inngest functions at the test database and a scripted model. */
function useRuntime(turns: ConstructorParameters<typeof MockProvider>[0] | Parameters<typeof MockProvider.fromTurns>[0]) {
  const pub = new MemoryPublisher();
  setRuntime({
    db: h.db,
    dryRun: true,
    services: testServices(),
    publisher: pub,
    provider: () => (typeof turns === "function" ? new MockProvider(turns) : MockProvider.fromTurns(turns)),
  });
  return pub;
}

const wake = (agentId: string, type = "manual") => ({ name: "arena/agent.wake", data: { agentId, trigger: { type } } }) as never;

/** Steps that would talk to Inngest itself (send events, durable waits) are mocked. */
const noop = (id: string, value: unknown = undefined) => ({ id, handler: () => value });
const sends = () => [noop("run-finished"), noop("wake")];

describe("agent-run function", () => {
  it("runs the agent as durable steps and releases the lock", async () => {
    useRuntime([
      { toolCalls: [{ name: "log_note", args: { text: "hello from inngest" } }] },
      { toolCalls: [{ name: "end_run", args: { summary: "said hello" } }] },
    ]);
    const t = new InngestTestEngine({ function: agentRun });
    const { result, ctx } = await t.execute({ events: [wake("claude")], steps: sends() });
    expect(result).toMatchObject({ status: "completed", stopReason: "end_run", summary: "said hello", steps: 2 });
    const stepIds = (ctx.step.run as unknown as { mock: { calls: [string][] } }).mock.calls.map((c) => c[0]);
    expect(stepIds).toEqual(["lock-owner", "acquire-lock-0", "start", "step-1", "step-2", "finish", "release-lock"]);
    expect(ctx.step.sendEvent).toHaveBeenCalledWith("run-finished", expect.objectContaining({ name: "arena/run.finished" }));
    expect(await lockHolder(h.db, "claude")).toBeNull();
    const [note] = await h.db.select().from(schema.logNotes);
    expect(note!.text).toBe("hello from inngest");
  });

  it("queues behind a busy agent by waiting for run.finished", async () => {
    useRuntime([{ content: "nothing to do" }]);
    const t = new InngestTestEngine({ function: agentRun });
    // The engine stops at the durable wait; that it registered the right wait is what matters here.
    const { ctx } = await t.execute({
      events: [wake("claude")],
      steps: [{ id: "acquire-lock-0", handler: () => false }, noop("wait-for-agent-0", null), ...sends()],
    });
    expect(ctx.step.waitForEvent).toHaveBeenCalledWith(
      "wait-for-agent-0",
      expect.objectContaining({ match: "data.agentId", timeout: "5m" }),
    );
  });

  it("skips the run without a model call when a kill switch is on", async () => {
    const pub = useRuntime([{ content: "should not run" }]);
    void pub;
    await ensureAgent(h.db, getAgentConfig("claude"));
    await h.db.update(schema.agents).set({ killed: true }).where(eq(schema.agents.id, "claude"));
    const t = new InngestTestEngine({ function: agentRun });
    const { result } = await t.execute({ events: [wake("claude")], steps: sends() });
    expect(result).toMatchObject({ status: "skipped" });
    expect(await h.db.select().from(schema.modelCalls)).toHaveLength(0);
    expect(await lockHolder(h.db, "claude")).toBeNull();
  });

  it("is configured for one active step per agent", () => {
    const cfg = agentRun["opts"] as { concurrency: unknown; retries: number };
    expect(cfg.concurrency).toEqual([{ key: "event.data.agentId", limit: 1 }, { limit: 3 }]);
  });
});

describe("scheduling functions", () => {
  it("nightly crons are staggered per agent in the arena timezone", () => {
    const crons = nightlyRuns.map((f) => (f["opts"] as { triggers: { cron: string }[] }).triggers[0]!.cron);
    expect(crons).toEqual(["TZ=Europe/Amsterdam 0 1 * * *", "TZ=Europe/Amsterdam 0 2 * * *", "TZ=Europe/Amsterdam 0 3 * * *"]);
  });

  it("nightly function wakes its agent", async () => {
    const t = new InngestTestEngine({ function: nightlyRuns[0]! });
    const { ctx } = await t.execute({ events: [{ name: "inngest/scheduled.timer", data: {} } as never], steps: sends() });
    expect(ctx.step.sendEvent).toHaveBeenCalledWith("wake", expect.objectContaining({
      name: "arena/agent.wake", data: { agentId: "claude", trigger: { type: "nightly" } },
    }));
  });

  it("reminders sleep until due, then wake the agent once", async () => {
    useRuntime([]);
    await ensureAgent(h.db, getAgentConfig("gpt"));
    const [r] = await h.db.insert(schema.reminders).values({ agentId: "gpt", dueAt: new Date("2026-12-12T09:00:00Z"), note: "check sales" }).returning();
    const event = { name: "arena/reminder.scheduled", data: { agentId: "gpt", reminderId: r!.id, dueAt: "2026-12-12T09:00:00.000Z" } } as never;
    const t = new InngestTestEngine({ function: reminderWake });
    const first = await t.execute({ events: [event], steps: [noop("wait-until-due"), ...sends()] });
    expect(first.ctx.step.sleepUntil).toHaveBeenCalledWith("wait-until-due", new Date("2026-12-12T09:00:00.000Z"));
    expect(first.result).toEqual({ woke: true });
    expect(first.ctx.step.sendEvent).toHaveBeenCalledWith("wake", expect.objectContaining({
      data: { agentId: "gpt", trigger: { type: "reminder", payload: expect.objectContaining({ note: "check sales" }) } },
    }));
    const [after] = await h.db.select().from(schema.reminders);
    expect(after!.status).toBe("fired");
    const second = await new InngestTestEngine({ function: reminderWake }).execute({ events: [event], steps: [noop("wait-until-due"), ...sends()] });
    expect(second.result).toEqual({ skipped: true });
  });

  it("business events are debounced and rate limited per agent", async () => {
    const opts = businessEventWake["opts"] as { debounce: { key: string; period: string }; rateLimit: { key: string; limit: number; period: string } };
    expect(opts.debounce).toMatchObject({ key: 'event.data.agentId + "-" + event.data.kind', period: "5m" });
    expect(opts.rateLimit).toEqual({ key: "event.data.agentId", limit: 12, period: "24h" });
    const t = new InngestTestEngine({ function: businessEventWake });
    const { ctx } = await t.execute({
      events: [{ name: "arena/business.event", data: { agentId: "claude", kind: "sale", payload: { orderId: "x" } } } as never],
      steps: sends(),
    });
    expect(ctx.step.sendEvent).toHaveBeenCalledWith("wake", expect.objectContaining({
      data: { agentId: "claude", trigger: { type: "sale", payload: expect.objectContaining({ latest: { orderId: "x" } }) } },
    }));
  });
});

void fixedClock;
