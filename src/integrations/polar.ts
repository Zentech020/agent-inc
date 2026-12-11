import { createHash } from "node:crypto";
import { createPolar, webhooks } from "@polar-sh/sdk/2026-10";
import type { CommerceProductInput, CommerceProvider, ProductFilePayload, ProviderRef } from "../services/types";

/**
 * Polar.sh (merchant of record): each arena product is a one-time USD product with a
 * "downloadables" benefit holding the file, sold through a checkout link.
 * API version 2026-10 of @polar-sh/sdk (snake_case fields).
 */

export type PolarClient = ReturnType<typeof createPolar>;

export function polarClient(env: { accessToken: string; server?: string; organizationId?: string }): PolarClient {
  const environment = env.server === "production" ? "production" : "sandbox";
  return createPolar({ accessToken: env.accessToken, environment, ...(env.organizationId ? { organizationId: env.organizationId } : {}) });
}

const PART_SIZE = 8 * 1024 * 1024;
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("base64");

export class PolarCommerce implements CommerceProvider {
  readonly name = "polar";
  constructor(
    private polar: PolarClient,
    private opts: { publicBaseUrl: string; fetch?: typeof fetch },
  ) {}

  /** Upload a file with Polar's multipart S3 flow; returns the Polar file id. */
  async uploadFile(file: ProductFilePayload): Promise<string> {
    const size = file.bytes.length;
    const parts = [];
    for (let start = 0, n = 1; start < size || n === 1; start += PART_SIZE, n++) {
      const end = Math.min(start + PART_SIZE, size);
      parts.push({ number: n, chunk_start: start, chunk_end: end, checksum_sha256_base64: sha256(file.bytes.subarray(start, end)) });
      if (end >= size) break;
    }
    const created = await this.polar.files.create({
      service: "downloadable",
      name: file.filename,
      mime_type: file.contentType,
      size,
      checksum_sha256_base64: sha256(file.bytes),
      upload: { parts },
    });
    const doFetch = this.opts.fetch ?? fetch;
    const completed = [];
    for (const p of created.upload.parts) {
      const body = file.bytes.slice(p.chunk_start, p.chunk_end);
      const res = await doFetch(p.url, { method: "PUT", headers: p.headers ?? {}, body, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`Polar file upload failed: part ${p.number} HTTP ${res.status}`);
      const etag = res.headers.get("etag");
      if (!etag) throw new Error(`Polar file upload: no ETag for part ${p.number}`);
      completed.push({ number: p.number, checksum_etag: etag, checksum_sha256_base64: p.checksum_sha256_base64 ?? null });
    }
    await this.polar.files.uploaded(created.id, { id: created.upload.id, path: created.upload.path, parts: completed });
    return created.id;
  }

  async createProduct(input: CommerceProductInput): Promise<{ ref: ProviderRef; checkoutUrl: string }> {
    const fileId = await this.uploadFile(input.file);
    const benefit = await this.polar.benefits.create({
      type: "downloadables",
      description: input.name.slice(0, 42),
      properties: { files: [fileId] },
      metadata: { agentId: input.agentId, arenaProductId: input.arenaProductId },
    });
    const product = await this.polar.products.create({
      name: input.name,
      description: input.description,
      prices: [{ amount_type: "fixed", price_amount: input.priceCents, price_currency: "usd" }],
      metadata: { agentId: input.agentId, arenaProductId: input.arenaProductId },
    });
    try {
      await this.polar.products.updateBenefits(product.id, { benefits: [benefit.id] });
      const link = await this.polar.checkoutLinks.create({
        payment_processor: "stripe",
        products: [product.id],
        success_url: `${this.opts.publicBaseUrl}/shop/${input.agentId}?purchased=1`,
        metadata: { agentId: input.agentId, arenaProductId: input.arenaProductId },
      });
      return {
        ref: { productId: product.id, benefitId: benefit.id, fileId, checkoutLinkId: link.id },
        checkoutUrl: link.url,
      };
    } catch (err) {
      await this.polar.products.update(product.id, { is_archived: true }).catch(() => undefined);
      throw err;
    }
  }

  async updateProduct(
    ref: ProviderRef,
    patch: { name?: string; description?: string; priceCents?: number; file?: ProductFilePayload },
  ): Promise<{ ref: ProviderRef; checkoutUrl?: string }> {
    const productId = need(ref, "productId");
    let next = { ...ref };
    if (patch.file) {
      const fileId = await this.uploadFile(patch.file);
      await this.polar.benefits.update(need(ref, "benefitId"), { type: "downloadables", properties: { files: [fileId] } });
      next = { ...next, fileId };
    }
    if (patch.name !== undefined || patch.description !== undefined || patch.priceCents !== undefined) {
      await this.polar.products.update(productId, {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.description !== undefined && { description: patch.description }),
        ...(patch.priceCents !== undefined && {
          prices: [{ amount_type: "fixed" as const, price_amount: patch.priceCents, price_currency: "usd" }],
        }),
      });
    }
    return { ref: next };
  }

  async archiveProduct(ref: ProviderRef): Promise<void> {
    await this.polar.products.update(need(ref, "productId"), { is_archived: true });
  }

  async refund(input: { providerOrderId: string; amountCents: number; reason: string }): Promise<{ refundId: string }> {
    const r = await this.polar.refunds.create({
      order_id: input.providerOrderId,
      amount: input.amountCents,
      reason: "customer_request",
      comment: input.reason.slice(0, 500),
      revoke_benefits: true,
    });
    return { refundId: r.id };
  }
}

function need(ref: ProviderRef, key: string): string {
  const v = ref[key];
  if (!v) throw new Error(`Product has no Polar ${key}`);
  return v;
}

/** Facts from a Polar webhook that the arena acts on (amounts in cents, before tax). */
export type PolarEvent =
  | { kind: "paid"; orderId: string; polarProductId: string | null; customerEmail: string | null; netCents: number; feeCents: number; currency: string; metadata: Record<string, unknown> }
  | { kind: "refunded"; orderId: string; refundedCents: number }
  | { kind: "ignored"; type: string };

/** Verify and parse a Polar webhook (Standard Webhooks signature). Throws on a bad signature. */
export async function parsePolarWebhook(raw: string, headers: Headers, secret: string): Promise<PolarEvent> {
  const h: Record<string, string> = {};
  headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
  let event;
  try {
    event = await webhooks.validateEvent(raw, h, secret);
  } catch (e) {
    if (e instanceof webhooks.PolarWebhookUnknownTypeError) return { kind: "ignored", type: e.eventType ?? "unknown" };
    throw e;
  }
  switch (event.type) {
    case "order.paid": {
      const o = event.data;
      return {
        kind: "paid", orderId: o.id, polarProductId: o.product_id ?? o.product?.id ?? null, customerEmail: o.customer?.email ?? null,
        netCents: o.net_amount, feeCents: o.platform_fee_amount ?? 0, currency: o.currency, metadata: (o.metadata ?? {}) as Record<string, unknown>,
      };
    }
    case "order.refunded":
    case "order.updated": {
      const o = event.data;
      if (event.type === "order.updated" && !(o.refunded_amount > 0)) return { kind: "ignored", type: event.type };
      return { kind: "refunded", orderId: o.id, refundedCents: o.refunded_amount };
    }
    default:
      return { kind: "ignored", type: event.type };
  }
}
