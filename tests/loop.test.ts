import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHistoryWindow, sanitizeRun, shrinkForWindow } from "../src/agent/context";
import { runAgent } from "../src/agent/loop";
import { ensureAgent, readMemory, setAgentKill, setGlobalKill } from "../src/agent/state";
import { schema, type DbHandle } from "../src/db/client";
import { recordLedger } from "../src/ledger/ledger";
import { usdToMicros } from "../src/lib/money";
import { MockProvider } from "../src/llm/mock";
import type { ChatMessage, ModelProvider } from "../src/llm/types";
import { fixedClock, testConfig, testDb, TZ } from "./helpers";

let h: DbHandle;
beforeEach(async () => { h = await testDb(); });
afterEach(async () => { await h.close(); });

const clock = () => fixedClock("2026-12-11T20:00:00Z");
const deps = (provider: ModelProvider, over: Partial<Parameters<typeof runAgent>[2]> = {}) => ({
  db: h.db, provider, dryRun: true, clock: clock(), tz: TZ, publicBaseUrl: "http://x", config: testConfig(), ...over,
});

describe("runAgent", () => {
  it("runs tools, ends on end_run, and logs everything", async () => {
    const p = MockProvider.fromTurns([
      { content: "hi", toolCalls: [{ name: "memory_append", args: { name: "notes.md", text: "- remember this" } }] },
      { toolCalls: [{ name: "get_scorecard", args: {} }, { name: "end_run", args: { summary: "did stuff" } }] },
      { content: "should never be reached" },
    ]);
    const r = await runAgent("test", { type: "nightly" }, deps(p));
    expect(r).toMatchObject({ status: "completed", stopReason: "end_run", summary: "did stuff", steps: 2 });

    const db = h.db;
    expect(await readMemory(db, "test", "notes.md")).toContain("- remember this");
    expect(await db.select().from(schema.modelCalls)).toHaveLength(2);
    const tools = await db.select().from(schema.toolCalls);
    expect(tools.map((t) => t.name)).toEqual(["memory_append", "get_scorecard", "end_run"]);
    const ledger = await db.select().from(schema.ledgerEntries);
    expect(ledger).toHaveLength(2);
    expect(ledger.every((l) => l.type === "token_cost")).toBe(true);
    const [run] = await db.select().from(schema.runs);
    expect(run!.costMicros).toBe(ledger.reduce((n, l) => n + l.amountMicros, 0));
    // user trigger + 2 assistant + 3 tool results
    expect(await db.select().from(schema.messages)).toHaveLength(6);
  });

  it("stops when the model stops calling tools, using its text as summary", async () => {
    const r = await runAgent("test", { type: "manual" }, deps(MockProvider.fromTurns([{ content: "Nothing to do." }])));
    expect(r).toMatchObject({ status: "completed", stopReason: "no_more_tool_calls", summary: "Nothing to do." });
  });

  it("returns tool errors to the model and keeps going", async () => {
    const p = MockProvider.fromTurns([
      { toolCalls: [{ name: "does_not_exist", args: {} }, { name: "memory_write", args: { name: "notes.md", content: "x".repeat(20_001) } }] },
      { toolCalls: [{ name: "end_run", args: { summary: "ok" } }] },
    ]);
    const r = await runAgent("test", { type: "manual" }, deps(p));
    expect(r.status).toBe("completed");
    const second = p.requests[1]!.messages;
    const toolMsgs = second.filter((m) => m.role === "tool") as { content: string }[];
    expect(toolMsgs[0]!.content).toContain("Unknown tool");
    expect(toolMsgs[1]!.content).toContain("limit is 20000");
    const errs = await h.db.select().from(schema.toolCalls).where(eq(schema.toolCalls.isError, true));
    expect(errs).toHaveLength(2);
  });

  it("enforces max steps", async () => {
    const p = new MockProvider(() => ({ toolCalls: [{ name: "get_scorecard", args: {} }] }));
    const r = await runAgent("test", { type: "manual" }, deps(p, { config: testConfig({ limits: { maxSteps: 3 } }) }));
    expect(r).toMatchObject({ status: "stopped", stopReason: "max_steps", steps: 3 });
  });

  it("enforces max tokens per run", async () => {
    const p = new MockProvider(() => ({ toolCalls: [{ name: "get_scorecard", args: {} }] }));
    const r = await runAgent("test", { type: "manual" }, deps(p, { config: testConfig({ limits: { maxTokensPerRun: 3000 } }) }));
    expect(r.stopReason).toBe("max_tokens_per_run");
    expect(r.steps).toBeLessThan(5);
  });

  it("hard-stops before exceeding the weekly token budget", async () => {
    // Each mock call costs ~$0.006; budget $0.02 allows only a few calls.
    const p = new MockProvider(() => ({ toolCalls: [{ name: "get_scorecard", args: {} }] }));
    const cfg = testConfig({ weeklyTokenBudgetUsd: 0.02 });
    const r = await runAgent("test", { type: "manual" }, deps(p, { config: cfg }));
    expect(r.stopReason).toBe("weekly_token_budget");
    expect(r.costUsd).toBeLessThanOrEqual(0.02);
  });

  it("skips the run when the weekly token budget is already used up", async () => {
    const cfg = testConfig({ weeklyTokenBudgetUsd: 1 });
    await ensureAgent(h.db, cfg);
    await recordLedger(h.db, { agentId: "test", type: "token_cost", amountMicros: usdToMicros(1), description: "x", occurredAt: new Date("2026-12-10T10:00:00Z") });
    const p = MockProvider.fromTurns([{ content: "x" }]);
    const r = await runAgent("test", { type: "nightly" }, deps(p, { config: cfg }));
    expect(r).toMatchObject({ status: "skipped", stopReason: "weekly_token_budget_exhausted" });
    expect(p.requests).toHaveLength(0);
  });

  it("budget resets in a new week", async () => {
    const cfg = testConfig({ weeklyTokenBudgetUsd: 1 });
    await ensureAgent(h.db, cfg);
    // Spent last week (before Mon 2026-12-07 00:00 Amsterdam).
    await recordLedger(h.db, { agentId: "test", type: "token_cost", amountMicros: usdToMicros(1), description: "x", occurredAt: new Date("2026-12-06T22:00:00Z") });
    const r = await runAgent("test", { type: "nightly" }, deps(MockProvider.fromTurns([{ content: "x" }]), { config: cfg }));
    expect(r.status).toBe("completed");
  });

  it("respects agent and global kill switches", async () => {
    await ensureAgent(h.db, testConfig());
    await setAgentKill(h.db, "test", true);
    const p = MockProvider.fromTurns([{ content: "x" }]);
    expect((await runAgent("test", { type: "nightly" }, deps(p))).status).toBe("skipped");
    await setAgentKill(h.db, "test", false);
    await setGlobalKill(h.db, true);
    expect((await runAgent("test", { type: "nightly" }, deps(p))).stopReason).toContain("global kill");
    expect(p.requests).toHaveLength(0);
  });

  it("stops mid-run when a kill switch is flipped", async () => {
    let n = 0;
    const p = new MockProvider(() => {
      n++;
      if (n === 2) void setGlobalKill(h.db, true);
      return { toolCalls: [{ name: "get_scorecard", args: {} }] };
    });
    const r = await runAgent("test", { type: "manual" }, deps(p));
    expect(r.status).toBe("stopped");
    expect(r.stopReason).toContain("kill");
  });

  it("marks the run failed when the model call throws", async () => {
    const p: ModelProvider = { name: "broken", complete: async () => { throw new Error("upstream 503"); } };
    const r = await runAgent("test", { type: "manual" }, deps(p));
    expect(r).toMatchObject({ status: "failed", stopReason: "error" });
    const [mc] = await h.db.select().from(schema.modelCalls);
    expect(mc!.error).toBe("upstream 503");
  });

  it("puts system prompt and memory first, and earlier runs in the history window", async () => {
    await runAgent("test", { type: "nightly" }, deps(MockProvider.fromTurns([
      { toolCalls: [{ name: "log_note", args: { text: "first" } }] },
      { toolCalls: [{ name: "end_run", args: { summary: "run one" } }] },
    ])));
    const p2 = MockProvider.fromTurns([{ content: "done" }]);
    await runAgent("test", { type: "email", payload: { from: "a@b.c" } }, deps(p2));
    const msgs = p2.requests[0]!.messages;
    expect(msgs[0]!.role).toBe("system");
    expect(msgs[0]!.content).toContain('<file name="POLICY.md">');
    expect(msgs[0]!.content).toContain("$5 of spending money per week");
    expect(msgs[1]!.role).toBe("user"); // first run's trigger
    const last = msgs[msgs.length - 1]!;
    expect(last.role).toBe("user");
    expect(last.content).toContain("# Wake-up: email");
    expect(last.content).toContain("run one"); // recent summaries
  });
});

describe("history window", () => {
  it("keeps only whole recent runs within the token budget", async () => {
    for (let i = 0; i < 5; i++) {
      await runAgent("test", { type: "manual" }, deps(MockProvider.fromTurns([
        { content: `run ${i} ${"x".repeat(2000)}` },
      ])));
    }
    const [last] = await h.db.insert(schema.runs).values({ agentId: "test", triggerType: "manual", model: "m", dryRun: true, status: "running" }).returning();
    const window = await buildHistoryWindow(h.db, "test", last!.id, 2_000);
    // Each run is ~1.5k tokens (big trigger message + 2k-char reply), so only the newest fits.
    expect(window[0]!.role).toBe("user");
    const texts = window.filter((m) => m.role === "assistant").map((m) => String(m.content).slice(0, 5));
    expect(texts).toEqual(["run 4"]);
  });

  it("shortens long tool-call arguments from earlier runs, keeping valid JSON", () => {
    const long = "x".repeat(5000);
    const m = shrinkForWindow({
      role: "assistant", content: null,
      tool_calls: [{ id: "a", type: "function", function: { name: "product_create", arguments: JSON.stringify({ name: "P", file: { files: [{ content: long }] } }) } }],
    }) as { tool_calls: { function: { arguments: string } }[] };
    const args = m.tool_calls[0]!.function.arguments;
    expect(args.length).toBeLessThan(600);
    expect(JSON.parse(args).name).toBe("P");
  });

  it("sanitizeRun drops an unfinished tool-call tail", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a", content: "ok" },
      { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "x", arguments: "{}" } }] },
    ];
    expect(sanitizeRun(msgs)).toHaveLength(3);
  });
});
