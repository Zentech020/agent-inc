import { decideApproval, publicApproval } from "../approvals/approvals";
import { recordRefundTotal, recordSale } from "../commerce/orders";
import { schema, type DB } from "../db/client";
import { recordInbound } from "../email/inbox";
import { microsToUsd } from "../lib/money";
import type { Scheduler, Services } from "../services/types";
import { eq } from "drizzle-orm";
import type { EventPublisher } from "./publisher";

/**
 * Entry points for everything that happens to an agent from outside. Webhooks (Polar, Resend)
 * and the admin UI call these; each records the fact first, then publishes a wake event.
 */

export async function handleInboundEmail(
  db: DB, pub: EventPublisher,
  e: Parameters<typeof recordInbound>[1],
) {
  const row = await recordInbound(db, e);
  if (row.isNew) await pub.businessEvent(e.agentId, "email", { emailId: row.id, from: row.fromAddr, subject: row.subject });
  return row;
}

export async function handleOrderPaid(db: DB, pub: EventPublisher, s: Parameters<typeof recordSale>[1]) {
  const r = await recordSale(db, s);
  if (r.isNew) {
    const [p] = s.productId ? await db.select().from(schema.products).where(eq(schema.products.id, s.productId)) : [];
    await pub.businessEvent(s.agentId, "sale", {
      orderId: r.orderId, productId: s.productId ?? null, productName: p?.name ?? null, amountUsd: microsToUsd(s.amountMicros),
    });
  }
  return r;
}

export async function handleOrderRefunded(
  db: DB, pub: EventPublisher,
  r: { agentId: string; orderId: string; totalRefundedMicros: number },
) {
  const delta = await recordRefundTotal(db, r.orderId, r.totalRefundedMicros);
  if (delta > 0) {
    await pub.businessEvent(r.agentId, "refund", { orderId: r.orderId, refundedUsd: microsToUsd(delta), totalRefundedUsd: microsToUsd(r.totalRefundedMicros) });
  }
  return delta;
}

/**
 * The operator decides an approval: execute it, then wake the agent with the outcome.
 * The decision stands even if the wake can't be sent; `wakeError` says so (the agent still sees
 * the outcome on its scorecard at its next run).
 */
export async function decideAndWake(
  db: DB, services: Services, pub: EventPublisher,
  approvalId: string, decision: { approve: boolean; note?: string },
) {
  const a = await decideApproval(db, services, approvalId, decision);
  let wakeError: string | undefined;
  try {
    await pub.wake(a.agentId, { type: "approval", payload: publicApproval(a) });
  } catch (e) {
    wakeError = e instanceof Error ? e.message : String(e);
  }
  return { ...a, wakeError };
}

export async function triggerManualRun(pub: EventPublisher, agentId: string, note?: string) {
  await pub.wake(agentId, { type: "manual", payload: note ? { note } : {} });
}

/** Scheduler backed by the event publisher: reminders become delayed wake-ups. */
export class PublisherScheduler implements Scheduler {
  readonly name = "inngest-scheduler";
  constructor(private pub: EventPublisher) {}
  async scheduleReminder(r: { reminderId: string; agentId: string; dueAt: Date }) {
    await this.pub.reminderScheduled(r);
  }
}
