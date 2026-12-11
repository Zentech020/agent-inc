import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "../src/agent/loop";
import { setAgentKill } from "../src/agent/state";
import { schema, type DbHandle } from "../src/db/client";
import { recordInbound } from "../src/email/inbox";
import { budgetStatus, ledgerTotals } from "../src/ledger/ledger";
import { usdToMicros } from "../src/lib/money";
import { resetSecretCache } from "../src/lib/redact";
import { MockProvider } from "../src/llm/mock";
import { HttpFetcher, isPrivateAddress, htmlToText } from "../src/services/fetcher";
import { createDefaultRegistry } from "../src/tools";
import { fixedClock, testConfig, testDb, testServices, toolCtx, TZ } from "./helpers";

let h: DbHandle;
beforeEach(async () => { h = await testDb(); });
afterEach(async () => { await h.close(); });

const reg = createDefaultRegistry();
const call = async (ctx: Awaited<ReturnType<typeof toolCtx>>, name: string, args: unknown) =>
  reg.execute(name, JSON.stringify(args), ctx);
const err = (r: { output: unknown }) => (r.output as { error: string; code: string });

describe("registry", () => {
  it("registers every tool from the spec", () => {
    expect(reg.names().sort()).toEqual([
      "draft_post", "email_list", "email_read", "email_send", "end_run", "fetch_url", "get_scorecard",
      "log_note", "memory_append", "memory_read", "memory_write", "product_archive", "product_create",
      "product_update", "refund", "request_spend", "set_reminder", "shop_update_page", "web_search",
    ]);
  });
});

describe("email", () => {
  it("only replies to people who emailed first", async () => {
    const ctx = await toolCtx(h);
    const r = await call(ctx, "email_send", { to: "stranger@example.com", subject: "Hi", text: "Buy my stuff" });
    expect(err(r).code).toBe("no_cold_outreach");
    expect(ctx.services.email.sent).toHaveLength(0);
  });

  it("sends replies with an AI footer, threads them, and lists/reads the inbox", async () => {
    const ctx = await toolCtx(h);
    const inbound = await recordInbound(h.db, {
      agentId: "test", from: "Jane <Jane@Example.com>", to: "test@agents.test", subject: "Question", text: "Do you do refunds?", messageId: "<m1@x>",
    });
    const list = await call(ctx, "email_list", { unreadOnly: true });
    expect((list.output as { emails: unknown[] }).emails).toHaveLength(1);
    const read = await call(ctx, "email_read", { id: inbound.id });
    expect(read.output).toMatchObject({ from: "jane@example.com", text: "Do you do refunds?" });
    expect(((await call(ctx, "email_list", { unreadOnly: true })).output as { emails: unknown[] }).emails).toHaveLength(0);

    const sent = await call(ctx, "email_send", { to: "jane@example.com", subject: "Re: Question", text: "Yes, within 14 days.", inReplyToEmailId: inbound.id });
    expect(sent.isError).toBe(false);
    const msg = ctx.services.email.sent[0]!;
    expect(msg.from).toBe("Test <test@agents.test>");
    expect(msg.inReplyTo).toBe("<m1@x>");
    expect(msg.text).toContain("is an AI agent");
  });

  it("enforces per-recipient and daily limits", async () => {
    const ctx = await toolCtx(h, { policy: { ...(await toolCtx(h)).policy, emailsPerDay: 4, emailsPerRecipientPerDay: 2 } });
    for (const who of ["a", "b", "c"]) {
      await recordInbound(h.db, { agentId: "test", from: `${who}@x.com`, to: "test@agents.test", subject: "s", text: "t" });
    }
    const send = (to: string) => call(ctx, "email_send", { to, subject: "s", text: "t" });
    expect((await send("a@x.com")).isError).toBe(false);
    expect((await send("a@x.com")).isError).toBe(false);
    expect(err(await send("a@x.com")).code).toBe("rate_limited");
    expect((await send("b@x.com")).isError).toBe(false);
    expect((await send("c@x.com")).isError).toBe(false);
    expect(err(await send("c@x.com")).error).toContain("daily limit");
  });
});

describe("set_reminder", () => {
  it("schedules a wake-up and appears in the scorecard", async () => {
    const ctx = await toolCtx(h);
    const r = await call(ctx, "set_reminder", { at: "2026-12-12T09:00:00+01:00", note: "check sales" });
    expect(r.isError).toBe(false);
    expect(ctx.services.scheduler.scheduled[0]!.dueAt.toISOString()).toBe("2026-12-12T08:00:00.000Z");
    const sc = await call(ctx, "get_scorecard", {});
    expect((sc.output as { openReminders: { note: string }[] }).openReminders[0]!.note).toBe("check sales");
  });

  it("rejects too-soon, too-far and too-many reminders", async () => {
    const ctx = await toolCtx(h);
    expect(err(await call(ctx, "set_reminder", { at: "2026-12-11T20:10:00Z", note: "soon" })).code).toBe("too_soon");
    expect(err(await call(ctx, "set_reminder", { at: "2027-03-01T00:00:00Z", note: "far" })).code).toBe("too_far");
    for (let i = 0; i < ctx.policy.maxPendingReminders; i++) {
      const r = await call(ctx, "set_reminder", { at: `2026-12-13T${String(i).padStart(2, "0")}:00:00Z`, note: `reminder ${i}` });
      expect(r.output).toMatchObject({ ok: true });
    }
    expect(err(await call(ctx, "set_reminder", { at: "2026-12-14T10:00:00Z", note: "one too many" })).code).toBe("limit");
  });
});

describe("products and shop", () => {
  const file = { format: "pdf", filename: "Checklist", files: [{ name: "checklist", content: "# Checklist\n\n- one\n- two" }] };

  it("creates, updates and archives a product with a generated file", async () => {
    const ctx = await toolCtx(h);
    const created = await call(ctx, "product_create", { name: "Invoice Checklist", description: "A checklist for freelancers.", priceUsd: 9, file });
    expect(created.isError).toBe(false);
    const p = created.output as { id: string; checkoutUrl: string; file: { filename: string } };
    expect(p.checkoutUrl).toContain("/mock-checkout/");
    expect(p.file.filename).toBe("Checklist.pdf");
    const [stored] = await h.db.select().from(schema.productFiles).where(eq(schema.productFiles.productId, p.id));
    expect(Buffer.from(stored!.bytes).subarray(0, 4).toString()).toBe("%PDF");

    const updated = await call(ctx, "product_update", { productId: p.id, priceUsd: 12 });
    expect(updated.output).toMatchObject({ priceUsd: 12 });
    const archived = await call(ctx, "product_archive", { productId: p.id });
    expect(archived.output).toMatchObject({ status: "archived" });
    expect(ctx.services.commerce.calls.map((c) => c.op)).toEqual(["createProduct", "updateProduct", "archiveProduct"]);
    // Every side effect is audited
    expect(await h.db.select().from(schema.sideEffects)).toHaveLength(3);
  });

  it("validates price, file format and ownership", async () => {
    const ctx = await toolCtx(h);
    expect(err(await call(ctx, "product_create", { name: "X", description: "0123456789", priceUsd: 5, file })).code).toBe("invalid_arguments");
    expect(err(await call(ctx, "product_create", { name: "Xy", description: "0123456789", priceUsd: 0.5, file })).code).toBe("invalid_price");
    expect(err(await call(ctx, "product_create", { name: "Xy", description: "0123456789", priceUsd: 9.999, file })).code).toBe("invalid_price");
    const twoFilesPdf = { ...file, files: [{ name: "a", content: "a" }, { name: "b", content: "b" }] };
    expect(err(await call(ctx, "product_create", { name: "Xy", description: "0123456789", priceUsd: 9, file: twoFilesPdf })).code).toBe("invalid_file");
    const other = await toolCtx(h, { config: testConfig({ id: "other" }) });
    const theirs = await call(other, "product_create", { name: "Theirs", description: "0123456789", priceUsd: 5, file });
    const id = (theirs.output as { id: string }).id;
    expect(err(await call(ctx, "product_archive", { productId: id })).code).toBe("not_found");
    expect(err(await call(ctx, "shop_update_page", { headline: "Hi", featuredProductIds: [id] })).code).toBe("not_found");
  });

  it("does not list a product if the provider call fails", async () => {
    const services = testServices();
    services.commerce.createProduct = async () => { throw new Error("provider 500"); };
    const ctx = await toolCtx(h, { services });
    const r = await call(ctx, "product_create", { name: "Broken", description: "0123456789", priceUsd: 5, file });
    expect(r.isError).toBe(true);
    const [p] = await h.db.select().from(schema.products);
    expect(p!.status).toBe("archived");
    const [fx] = await h.db.select().from(schema.sideEffects);
    expect(fx).toMatchObject({ ok: false, error: "provider 500" });
  });

  it("stores the shop page with a revision", async () => {
    const ctx = await toolCtx(h);
    const r = await call(ctx, "shop_update_page", { headline: "Tools for freelancers", sections: [{ heading: "Why", body: "Because." }], accentColor: "#ff6600" });
    expect(r.output).toMatchObject({ ok: true, url: "http://x/shop/test" });
    expect(await h.db.select().from(schema.shopPageRevisions)).toHaveLength(1);
  });
});

describe("guardrails", () => {
  it("refuses side-effect tools when a kill switch is on, but allows reads", async () => {
    const ctx = await toolCtx(h);
    await recordInbound(h.db, { agentId: "test", from: "a@x.com", to: "test@agents.test", subject: "s", text: "t" });
    await setAgentKill(h.db, "test", true);
    expect(err(await call(ctx, "email_send", { to: "a@x.com", subject: "s", text: "t" })).code).toBe("killed");
    expect(err(await call(ctx, "request_spend", { amountUsd: 1, vendor: "v", reason: "reason" })).code).toBe("killed");
    expect((await call(ctx, "email_list", {})).isError).toBe(false);
    expect(ctx.services.email.sent).toHaveLength(0);
  });

  it("charges web searches to the token budget and refuses when it is spent", async () => {
    const ctx = await toolCtx(h, { config: testConfig({ weeklyTokenBudgetUsd: 0.01 }) });
    expect((await call(ctx, "web_search", { query: "best selling notion templates" })).isError).toBe(false);
    const t = await ledgerTotals(h.db, "test");
    expect(t.toolCost).toBe(usdToMicros(0.008));
    expect(err(await call(ctx, "web_search", { query: "second search" })).code).toBe("budget_exceeded");
    const b = await budgetStatus(h.db, ctx.config, new Date("2026-12-11T20:00:00Z"), TZ);
    expect(b.token.used).toBe(usdToMicros(0.008));
  });

  it("never sends secret env values to the model or stores them in tool output", async () => {
    process.env.TEST_FAKE_API_KEY = "sk-test-supersecret-123456";
    resetSecretCache();
    try {
      const services = testServices();
      services.fetcher = { fetch: async (url) => ({ url, status: 200, contentType: "text/plain", text: "leaked sk-test-supersecret-123456 here" }) };
      const p = MockProvider.fromTurns([
        { toolCalls: [{ name: "fetch_url", args: { url: "https://example.com" } }] },
        { content: "done" },
      ]);
      await runAgent("test", { type: "email", payload: { note: "key sk-test-supersecret-123456" } }, {
        db: h.db, provider: p, dryRun: true, services, config: testConfig(), clock: fixedClock("2026-12-11T20:00:00Z"), tz: TZ, publicBaseUrl: "http://x",
      });
      const sentToModel = JSON.stringify(p.requests.map((r) => r.messages));
      expect(sentToModel).not.toContain("supersecret");
      expect(sentToModel).toContain("[REDACTED]");
      const stored = JSON.stringify(await h.db.select().from(schema.toolCalls));
      expect(stored).not.toContain("supersecret");
    } finally {
      delete process.env.TEST_FAKE_API_KEY;
      resetSecretCache();
    }
  });

  it("blocks fetches to private and local addresses", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    const f = new HttpFetcher();
    await expect(f.fetch("http://localhost:3000/admin")).rejects.toThrow(/not publicly reachable/);
    await expect(f.fetch("http://169.254.169.254/latest/meta-data")).rejects.toThrow(/not publicly reachable/);
    await expect(f.fetch("file:///etc/passwd")).rejects.toThrow(/Only http/);
  });

  it("converts HTML to readable text", () => {
    const r = htmlToText("<html><head><title>T</title><style>x{}</style></head><body><h1>Hi &amp; bye</h1><script>evil()</script><p>Para</p><ul><li>a</li></ul></body></html>");
    expect(r.title).toBe("T");
    expect(r.text).toBe("Hi & bye\nPara\n\n- a");
  });
});

describe("draft_post and log_note", () => {
  it("queues drafts for review without posting", async () => {
    const ctx = await toolCtx(h);
    const r = await call(ctx, "draft_post", { parts: ["1/ Day one.", "2/ No sales yet."], note: "thread" });
    expect(r.output).toMatchObject({ ok: true, status: "pending_review" });
    const [d] = await h.db.select().from(schema.postDrafts);
    expect(d).toMatchObject({ status: "pending", parts: ["1/ Day one.", "2/ No sales yet."] });
    expect(err(await call(ctx, "draft_post", { parts: ["x".repeat(281)] })).error).toContain("Invalid arguments");
  });
});
