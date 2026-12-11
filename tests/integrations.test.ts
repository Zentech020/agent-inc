import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { Resend } from "resend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureAgent } from "../src/agent/state";
import { agentConfigs } from "../src/config";
import { schema, type DbHandle } from "../src/db/client";
import { recordInbound } from "../src/email/inbox";
import { handleInboundEmail } from "../src/events/handlers";
import { MemoryPublisher } from "../src/events/publisher";
import { PolarCommerce, parsePolarWebhook, type PolarClient } from "../src/integrations/polar";
import { handlePolarEvent } from "../src/integrations/polarWebhook";
import { parseResendWebhook, ResendEmail, routeRecipient, stripQuoted } from "../src/integrations/resend";
import { ledgerTotals } from "../src/ledger/ledger";
import { usdToMicros } from "../src/lib/money";
import { checkModels } from "../src/ops/doctor";
import { createServices } from "../src/services";
import { SlackNotifier } from "../src/services/slack";
import { testDb } from "./helpers";

let h: DbHandle;
beforeEach(async () => {
  h = await testDb();
  for (const c of agentConfigs) await ensureAgent(h.db, c);
});
afterEach(async () => {
  await h.close();
  vi.unstubAllGlobals();
});

const A = agentConfigs[0]!.id;

/** Standard Webhooks signature (used by both Polar and Resend). */
function sign(body: string, key: Buffer, id = "msg_1", ts = Math.floor(Date.now() / 1000)) {
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return { id, ts: String(ts), signature: `v1,${sig}` };
}

describe("doctor: model check", () => {
  const cfg = agentConfigs[0]!;
  it("passes for a tool-capable model and fails otherwise", () => {
    const ok = checkModels([{ id: cfg.model, supported_parameters: ["tools"], pricing: { prompt: "0.000003", completion: "0.000015" } }], [cfg]);
    expect(ok[0]).toMatchObject({ status: "ok" });
    expect(ok[0]!.detail).toContain("$3.00 in / $15.00 out");
    expect(checkModels([{ id: cfg.model, supported_parameters: ["temperature"] }], [cfg])[0]!.status).toBe("fail");
    const missing = checkModels([{ id: `${cfg.model.split("/")[0]}/other` }], [cfg])[0]!;
    expect(missing.status).toBe("fail");
    expect(missing.detail).toContain("/other");
  });
});

describe("live services", () => {
  const full = {
    TAVILY_API_KEY: "t", POLAR_ACCESS_TOKEN: "p", RESEND_API_KEY: "re_x", EMAIL_DOMAIN: "agents.test",
    SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/x", PUBLIC_BASE_URL: "https://arena.test",
  };
  const scheduler = { name: "s", scheduleReminder: async () => {} };
  it("refuses to start with missing keys, http URLs or no scheduler", () => {
    expect(() => createServices({ dryRun: false, publicBaseUrl: "https://arena.test", env: {}, scheduler })).toThrow(/TAVILY_API_KEY.*SLACK_WEBHOOK_URL/);
    expect(() => createServices({ dryRun: false, publicBaseUrl: "http://arena.test", env: full, scheduler })).toThrow(/https/);
    expect(() => createServices({ dryRun: false, publicBaseUrl: "https://arena.test", env: full })).toThrow(/scheduler/);
  });
  it("uses Polar, Resend, Slack and Tavily when configured", () => {
    const s = createServices({ dryRun: false, publicBaseUrl: "https://arena.test", env: full, scheduler });
    expect([s.commerce.name, s.email.name, s.notifier.name, s.search.name]).toEqual(["polar", "resend", "slack", "tavily"]);
    expect(s.dryRun).toBe(false);
  });
});

describe("slack", () => {
  it("posts escaped text with an admin link", async () => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    await new SlackNotifier("https://hooks.slack.com/services/x").notify({ text: "Spend <$12> & more", url: "https://a/admin" });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.text).toBe("Spend &lt;$12&gt; &amp; more\n<https://a/admin|Open in admin>");
    expect(() => new SlackNotifier("https://evil.test/hook")).toThrow();
  });
});

describe("resend", () => {
  it("routes mail to agents by address", () => {
    expect(routeRecipient(["Someone <x@other.test>", `"Shop" <${A.toUpperCase()}+promo@Agents.Test>`], "agents.test")).toEqual({ agentId: A, address: `${A}+promo@agents.test` });
    expect(routeRecipient(["nobody@agents.test"], "agents.test")).toBeNull();
  });

  it("strips quoted reply history", () => {
    expect(stripQuoted("Thanks!\n\nOn Mon, 1 Dec 2026 at 10:00, Bot <b@x> wrote:\n> old text")).toBe("Thanks!");
    expect(stripQuoted("Line one\n> quoted\nmy answer")).toBe("Line one\n> quoted\nmy answer");
  });

  it("sends replies with threading headers", async () => {
    const send = vi.fn(async () => ({ data: { id: "em_1" }, error: null, headers: null }));
    const r = await new ResendEmail({ emails: { send } } as never).send({ from: "A <a@x>", to: "b@y", subject: "Hello", text: "hi", inReplyTo: "<m1@y>" });
    expect(r.providerId).toBe("em_1");
    expect(send.mock.calls[0]).toMatchObject([{ subject: "Re: Hello", headers: { "In-Reply-To": "<m1@y>", References: "<m1@y>" } }]);
    const failing = vi.fn(async () => ({ data: null, error: { name: "validation_error", message: "bad from", statusCode: 422 }, headers: null }));
    await expect(new ResendEmail({ emails: { send: failing } } as never).send({ from: "a", to: "b", subject: "s", text: "t" })).rejects.toThrow(/validation_error/);
  });

  it("verifies the webhook, fetches the email and stores it once", async () => {
    const key = randomBytes(24);
    const secret = `whsec_${key.toString("base64")}`;
    const event = {
      type: "email.received", created_at: "2026-12-11T10:00:00Z",
      data: { email_id: "rcv_1", created_at: "2026-12-11T10:00:00Z", from: "Fan <fan@ext.test>", to: [`${A}@agents.test`], bcc: [], cc: [], received_for: [], message_id: "<m1@ext.test>", subject: "Question", attachments: [] },
    };
    const raw = JSON.stringify(event);
    const s = sign(raw, key);
    const headers = new Headers({ "svix-id": s.id, "svix-timestamp": s.ts, "svix-signature": s.signature });
    const get = vi.fn(async () => ({
      data: { from: "Fan <fan@ext.test>", subject: "Question", text: "Does it work?\n\nOn Mon someone wrote:\n> x", html: null, headers: { "In-Reply-To": "<prev@agents.test>" }, message_id: "<m1@ext.test>", created_at: "2026-12-11T10:00:00Z", attachments: [] },
      error: null, headers: null,
    }));
    const client = { webhooks: new Resend("re_test").webhooks, emails: { receiving: { get } } } as never;

    const parsed = await parseResendWebhook(client, raw, headers, { webhookSecret: secret, emailDomain: "agents.test" });
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") return;
    expect(parsed.email).toMatchObject({ agentId: A, text: "Does it work?", inReplyTo: "<prev@agents.test>", providerId: "rcv_1" });

    await expect(parseResendWebhook(client, raw.replace("Question", "Hacked"), headers, { webhookSecret: secret, emailDomain: "agents.test" })).rejects.toThrow();

    const pub = new MemoryPublisher();
    const first = await handleInboundEmail(h.db, pub, parsed.email);
    const again = await handleInboundEmail(h.db, pub, parsed.email);
    expect(first.isNew).toBe(true);
    expect(again.isNew).toBe(false);
    expect(again.id).toBe(first.id);
    expect(pub.events).toHaveLength(1);
    expect(await h.db.select().from(schema.emails)).toHaveLength(1);
  });

  it("stores emails without a provider id every time (simulations)", async () => {
    const e = { agentId: A, from: "a@b.c", to: `${A}@x`, subject: "s", text: "t" };
    await recordInbound(h.db, e);
    await recordInbound(h.db, e);
    expect(await h.db.select().from(schema.emails)).toHaveLength(2);
  });
});

describe("polar", () => {
  const secret = "polar_whs_test_secret";
  const deliver = async (payload: unknown, s = secret) => {
    const raw = JSON.stringify(payload);
    const sig = sign(raw, Buffer.from(secret, "utf8"));
    return parsePolarWebhook(raw, new Headers({ "webhook-id": sig.id, "webhook-timestamp": sig.ts, "webhook-signature": sig.signature }), s);
  };

  it("verifies signatures and maps orders", async () => {
    const order = {
      id: "ord_1", status: "paid", product_id: "polar_prod_1", product: { id: "polar_prod_1" }, customer: { email: "buyer@x.test" },
      net_amount: 900, platform_fee_amount: 76, currency: "usd", refunded_amount: 0, metadata: {},
    };
    expect(await deliver({ type: "order.paid", timestamp: "", data: order })).toMatchObject({ kind: "paid", orderId: "ord_1", netCents: 900, feeCents: 76, customerEmail: "buyer@x.test" });
    expect(await deliver({ type: "order.refunded", timestamp: "", data: { ...order, refunded_amount: 400 } })).toEqual({ kind: "refunded", orderId: "ord_1", refundedCents: 400 });
    expect((await deliver({ type: "order.updated", timestamp: "", data: order })).kind).toBe("ignored");
    expect((await deliver({ type: "some.future.event", data: {} })).kind).toBe("ignored");
    await expect(deliver({ type: "order.paid", data: order }, "wrong secret")).rejects.toThrow();
  });

  it("records sales at net with the Polar fee, refunds as deltas, idempotently", async () => {
    const [p] = await h.db.insert(schema.products).values({
      agentId: A, name: "Checklist", description: "d", priceMicros: usdToMicros(9), provider: "polar", providerRef: { productId: "polar_prod_1" },
    }).returning();
    const pub = new MemoryPublisher();
    const paid = { kind: "paid" as const, orderId: "ord_1", polarProductId: "polar_prod_1", customerEmail: "b@x", netCents: 900, feeCents: 76, currency: "usd", metadata: {} };
    expect((await handlePolarEvent(h.db, pub, paid)).status).toBe("sale recorded");
    expect((await handlePolarEvent(h.db, pub, paid)).status).toBe("sale already recorded");
    let t = await ledgerTotals(h.db, A);
    expect(t.revenue).toBe(usdToMicros(9));
    expect(t.adjustments).toBe(-usdToMicros(0.76));
    const [order] = await h.db.select().from(schema.orders);
    expect(order).toMatchObject({ productId: p!.id, customerEmail: "b@x", provider: "polar" });

    await handlePolarEvent(h.db, pub, { kind: "refunded", orderId: "ord_1", refundedCents: 400 });
    await handlePolarEvent(h.db, pub, { kind: "refunded", orderId: "ord_1", refundedCents: 400 });
    await handlePolarEvent(h.db, pub, { kind: "refunded", orderId: "ord_1", refundedCents: 900 });
    t = await ledgerTotals(h.db, A);
    expect(t.refunds).toBe(usdToMicros(9));
    expect(pub.events.filter((e) => e.name === "arena/business.event")).toHaveLength(3); // sale + 2 refund deltas

    expect((await handlePolarEvent(h.db, pub, { ...paid, orderId: "ord_2", polarProductId: "not_ours" })).status).toMatch(/not an arena product/);
    expect((await handlePolarEvent(h.db, pub, { ...paid, orderId: "ord_3", currency: "eur" })).status).toMatch(/currency/);
    expect((await handlePolarEvent(h.db, pub, { kind: "refunded", orderId: "nope", refundedCents: 1 })).status).toMatch(/unknown order/);
    expect(await h.db.select().from(schema.orders).where(eq(schema.orders.agentId, A))).toHaveLength(1);
  });

  it("creates a product: file upload, downloadable benefit, product, checkout link", async () => {
    const calls: string[] = [];
    const polar = {
      files: {
        create: vi.fn(async (b: { size: number }) => { calls.push("files.create"); return { id: "file_1", upload: { id: "up_1", path: "p/1", parts: [{ number: 1, chunk_start: 0, chunk_end: b.size, url: "https://s3.test/put", headers: { "x-amz": "1" }, checksum_sha256_base64: "abc" }] } }; }),
        uploaded: vi.fn(async () => { calls.push("files.uploaded"); return {}; }),
      },
      benefits: { create: vi.fn(async () => { calls.push("benefits.create"); return { id: "ben_1" }; }), update: vi.fn() },
      products: {
        create: vi.fn(async () => { calls.push("products.create"); return { id: "prod_1" }; }),
        updateBenefits: vi.fn(async () => { calls.push("products.updateBenefits"); return {}; }),
        update: vi.fn(async () => { calls.push("products.update"); return {}; }),
      },
      checkoutLinks: { create: vi.fn(async () => { calls.push("checkoutLinks.create"); return { id: "cl_1", url: "https://buy.polar.sh/cl_1" }; }) },
      refunds: { create: vi.fn(async () => ({ id: "ref_1" })) },
    };
    const put = vi.fn(async () => new Response(null, { status: 200, headers: { etag: '"etag1"' } }));
    const commerce = new PolarCommerce(polar as unknown as PolarClient, { publicBaseUrl: "https://arena.test", fetch: put as unknown as typeof fetch });
    const bytes = new TextEncoder().encode("# Checklist");
    const r = await commerce.createProduct({ arenaProductId: "ap1", agentId: A, name: "Checklist", description: "d", priceCents: 900, file: { filename: "c.md", contentType: "text/markdown", bytes } });

    expect(calls).toEqual(["files.create", "files.uploaded", "benefits.create", "products.create", "products.updateBenefits", "checkoutLinks.create"]);
    expect(r).toEqual({ ref: { productId: "prod_1", benefitId: "ben_1", fileId: "file_1", checkoutLinkId: "cl_1" }, checkoutUrl: "https://buy.polar.sh/cl_1" });
    expect(polar.files.uploaded.mock.calls[0]).toEqual(["file_1", { id: "up_1", path: "p/1", parts: [{ number: 1, checksum_etag: '"etag1"', checksum_sha256_base64: "abc" }] }]);
    expect(polar.products.create.mock.calls[0]).toMatchObject([{ prices: [{ amount_type: "fixed", price_amount: 900, price_currency: "usd" }], metadata: { agentId: A } }]);

    // A failure after the product exists archives it in Polar.
    polar.checkoutLinks.create.mockRejectedValueOnce(new Error("boom"));
    await expect(commerce.createProduct({ arenaProductId: "ap2", agentId: A, name: "X", description: "d", priceCents: 500, file: { filename: "x.md", contentType: "text/markdown", bytes } })).rejects.toThrow("boom");
    expect(polar.products.update).toHaveBeenLastCalledWith("prod_1", { is_archived: true });

    await commerce.refund({ providerOrderId: "ord_1", amountCents: 400, reason: "asked nicely" });
    expect(polar.refunds.create).toHaveBeenCalledWith({ order_id: "ord_1", amount: 400, reason: "customer_request", comment: "asked nicely", revoke_benefits: true });
  });
});
