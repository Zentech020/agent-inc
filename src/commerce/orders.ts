import { and, desc, eq } from "drizzle-orm";
import { schema, type DB } from "../db/client";
import { recordLedger } from "../ledger/ledger";

/**
 * Record a sale (from a webhook or a simulation). Idempotent per provider order id:
 * webhook retries never double-count revenue.
 */
export async function recordSale(
  db: DB,
  s: { agentId: string; provider: string; providerOrderId: string; productId?: string | null; customerEmail?: string | null; amountMicros: number; occurredAt?: Date },
): Promise<{ orderId: string; isNew: boolean }> {
  const inserted = await db
    .insert(schema.orders)
    .values({
      agentId: s.agentId, provider: s.provider, providerOrderId: s.providerOrderId, productId: s.productId ?? null,
      customerEmail: s.customerEmail ?? null, amountMicros: s.amountMicros, createdAt: s.occurredAt ?? new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: schema.orders.id });
  const [order] = inserted.length
    ? inserted
    : await db.select({ id: schema.orders.id }).from(schema.orders)
        .where(and(eq(schema.orders.provider, s.provider), eq(schema.orders.providerOrderId, s.providerOrderId)));
  await recordLedger(db, {
    agentId: s.agentId, type: "sale", amountMicros: s.amountMicros, description: `Order ${s.providerOrderId}`,
    ref: `sale:${s.provider}:${s.providerOrderId}`, meta: { orderId: order!.id, productId: s.productId }, occurredAt: s.occurredAt,
  });
  return { orderId: order!.id, isNew: inserted.length > 0 };
}

/**
 * Bring an order's refunded total up to `totalRefundedMicros` (cumulative, as providers report it).
 * Writes only the delta to the ledger, keyed by the new total, so the refund tool and the
 * refund webhook can both report the same refund without double-counting.
 */
export async function recordRefundTotal(
  db: DB,
  orderId: string,
  totalRefundedMicros: number,
  meta?: Record<string, unknown>,
): Promise<number> {
  const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
  if (!o) throw new Error(`Unknown order ${orderId}`);
  const delta = totalRefundedMicros - o.refundedMicros;
  if (delta <= 0) return 0;
  const inserted = await recordLedger(db, {
    agentId: o.agentId, type: "refund", amountMicros: delta, description: `Refund on order ${o.providerOrderId}`,
    ref: `refund:${o.provider}:${o.providerOrderId}:${totalRefundedMicros}`, meta: { orderId, ...meta },
  });
  if (inserted) await db.update(schema.orders).set({ refundedMicros: totalRefundedMicros }).where(eq(schema.orders.id, orderId));
  return inserted ? delta : 0;
}

export async function recentOrders(db: DB, agentId: string, limit = 10) {
  return db
    .select({
      id: schema.orders.id, productId: schema.orders.productId, amountMicros: schema.orders.amountMicros,
      refundedMicros: schema.orders.refundedMicros, customerEmail: schema.orders.customerEmail, createdAt: schema.orders.createdAt,
    })
    .from(schema.orders)
    .where(eq(schema.orders.agentId, agentId))
    .orderBy(desc(schema.orders.createdAt))
    .limit(limit);
}
