import { and, eq, sql } from "drizzle-orm";
import { schema, type DB } from "../db/client";
import { handleOrderPaid, handleOrderRefunded } from "../events/handlers";
import type { EventPublisher } from "../events/publisher";
import { recordLedger } from "../ledger/ledger";
import type { PolarEvent } from "./polar";

const CENT = 10_000; // micro-dollars per cent

/**
 * Apply a verified Polar event. Sales are recorded at the net amount (after discounts, before
 * tax); Polar's platform fee is booked as a negative adjustment so profit is real. Idempotent:
 * webhook retries change nothing.
 */
export async function handlePolarEvent(db: DB, pub: EventPublisher, e: PolarEvent): Promise<{ status: string }> {
  if (e.kind === "ignored") return { status: `ignored ${e.type}` };

  if (e.kind === "paid") {
    if (e.currency.toLowerCase() !== "usd") return { status: `ignored: currency ${e.currency}` };
    const product = e.polarProductId
      ? (await db.select().from(schema.products).where(and(
          eq(schema.products.provider, "polar"),
          sql`${schema.products.providerRef}->>'productId' = ${e.polarProductId}`,
        )))[0]
      : undefined;
    const agentId = product?.agentId ?? (typeof e.metadata.agentId === "string" ? e.metadata.agentId : undefined);
    if (!agentId) return { status: "ignored: not an arena product" };
    const r = await handleOrderPaid(db, pub, {
      agentId, provider: "polar", providerOrderId: e.orderId, productId: product?.id ?? null,
      customerEmail: e.customerEmail, amountMicros: e.netCents * CENT,
    });
    if (e.feeCents > 0) {
      await recordLedger(db, {
        agentId, type: "adjustment", amountMicros: -e.feeCents * CENT, description: `Polar fee on order ${e.orderId}`,
        ref: `polar-fee:${e.orderId}`, meta: { orderId: r.orderId },
      });
    }
    return { status: r.isNew ? "sale recorded" : "sale already recorded" };
  }

  const [order] = await db.select().from(schema.orders)
    .where(and(eq(schema.orders.provider, "polar"), eq(schema.orders.providerOrderId, e.orderId)));
  if (!order) return { status: "ignored: unknown order" };
  const delta = await handleOrderRefunded(db, pub, { agentId: order.agentId, orderId: order.id, totalRefundedMicros: e.refundedCents * CENT });
  return { status: delta > 0 ? "refund recorded" : "refund already recorded" };
}
