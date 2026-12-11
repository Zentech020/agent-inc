import { and, eq, sql } from "drizzle-orm";
import type { ArenaPolicy } from "../config";
import type { AgentConfig } from "../config/schema";
import { recordRefundTotal } from "../commerce/orders";
import { schema, type DB } from "../db/client";
import type { ApprovalStatus } from "../db/schema";
import { budgetStatus, recordLedger } from "../ledger/ledger";
import { formatUsd, microsToUsd, usdToMicros } from "../lib/money";
import { withSideEffect } from "../services/audit";
import type { Services } from "../services/types";
import { ToolError } from "../tools/types";

interface Ctx {
  db: DB; services: Services; policy: ArenaPolicy; config: AgentConfig; agentId: string; runId?: string; now: Date; tz: string;
}

type Approval = typeof schema.approvals.$inferSelect;

export function publicApproval(a: Approval) {
  return {
    id: a.id, kind: a.kind, amountUsd: microsToUsd(a.amountMicros), details: a.details, status: a.status,
    decisionNote: a.decisionNote, createdAt: a.createdAt.toISOString(), decidedAt: a.decidedAt?.toISOString() ?? null,
  };
}

async function notifyPending(ctx: Pick<Ctx, "db" | "services" | "agentId" | "runId">, a: Approval, text: string) {
  await withSideEffect(
    ctx.db,
    { agentId: ctx.agentId, runId: ctx.runId, service: ctx.services.notifier.name, action: "approval_requested", dryRun: ctx.services.dryRun, payload: { approvalId: a.id } },
    () => ctx.services.notifier.notify({ text, url: `${ctx.services.publicBaseUrl}/admin/approvals#${a.id}` }),
  );
}

/**
 * request_spend: under the auto-approve threshold and within budget → approved and booked now.
 * Otherwise → pending approval for the operator (the amount is reserved against the budget).
 * Anything over the remaining weekly spend budget is refused outright.
 */
export async function requestSpend(ctx: Ctx, input: { amountUsd: number; vendor: string; reason: string }) {
  const amount = usdToMicros(input.amountUsd);
  if (amount <= 0) throw new ToolError("Amount must be positive", "invalid_amount");
  const b = await budgetStatus(ctx.db, ctx.config, ctx.now, ctx.tz);
  if (amount > b.spend.left) {
    throw new ToolError(
      `Refused: ${formatUsd(amount)} exceeds your remaining weekly spend budget of ${formatUsd(Math.max(0, b.spend.left))} (budget ${formatUsd(b.spend.budget)}, used ${formatUsd(b.spend.used)}, pending ${formatUsd(b.spend.pending)}).`,
      "budget_exceeded",
    );
  }
  const auto = amount < usdToMicros(ctx.policy.autoApproveSpendBelowUsd);
  const details = { vendor: input.vendor, reason: input.reason };
  const [a] = await ctx.db
    .insert(schema.approvals)
    .values({
      agentId: ctx.agentId, runId: ctx.runId, kind: "spend", amountMicros: amount, details,
      status: auto ? "auto_approved" : "pending", decidedAt: auto ? ctx.now : null, createdAt: ctx.now,
    })
    .returning();
  if (auto) {
    await recordLedger(ctx.db, {
      agentId: ctx.agentId, type: "spend", amountMicros: amount, description: `${input.vendor}: ${input.reason}`,
      ref: `approval:${a!.id}`, runId: ctx.runId, occurredAt: ctx.now,
    });
    return {
      ...publicApproval(a!),
      message: `Auto-approved and recorded in your ledger. The operator pays ${input.vendor} by hand; this is not instant.`,
    };
  }
  await notifyPending(ctx, a!, `💸 *${ctx.config.displayName}* requests ${formatUsd(amount)} for *${input.vendor}*: ${input.reason}`);
  return { ...publicApproval(a!), message: "Waiting for the operator's approval. You will be woken when it is decided." };
}

async function ownOrder(ctx: Pick<Ctx, "db" | "agentId">, orderId: string) {
  const [o] = await ctx.db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.agentId, ctx.agentId)));
  if (!o) throw new ToolError(`No order ${orderId} in your shop`, "not_found");
  return o;
}

async function pendingRefundMicros(db: DB, orderId: string): Promise<number> {
  const [r] = await db
    .select({ total: sql<string>`coalesce(sum(${schema.approvals.amountMicros}), 0)` })
    .from(schema.approvals)
    .where(and(
      eq(schema.approvals.kind, "refund"),
      eq(schema.approvals.status, "pending"),
      sql`${schema.approvals.details}->>'orderId' = ${orderId}`,
    ));
  return Number(r?.total ?? 0);
}

async function executeRefund(
  ctx: Pick<Ctx, "db" | "services" | "agentId" | "runId">, orderId: string, amount: number, reason: string,
) {
  const o = await ownOrder(ctx, orderId);
  const res = await withSideEffect(
    ctx.db,
    { agentId: ctx.agentId, runId: ctx.runId, service: ctx.services.commerce.name, action: "refund", dryRun: ctx.services.dryRun, payload: { orderId, amountMicros: amount, reason } },
    () => ctx.services.commerce.refund({ providerOrderId: o.providerOrderId, amountCents: Math.round(microsToUsd(amount) * 100), reason }),
  );
  await recordRefundTotal(ctx.db, orderId, o.refundedMicros + amount, { refundId: res.refundId });
  return res;
}

/** refund: up to the auto limit runs now; larger refunds need approval. */
export async function requestRefund(ctx: Ctx, input: { orderId: string; amountUsd: number; reason: string }) {
  const amount = usdToMicros(input.amountUsd);
  if (amount <= 0) throw new ToolError("Amount must be positive", "invalid_amount");
  const o = await ownOrder(ctx, input.orderId);
  const refundable = o.amountMicros - o.refundedMicros - (await pendingRefundMicros(ctx.db, o.id));
  if (amount > refundable) {
    throw new ToolError(`Refused: only ${formatUsd(Math.max(0, refundable))} of this order can still be refunded.`, "exceeds_order");
  }
  const details = { orderId: o.id, reason: input.reason };
  if (amount <= usdToMicros(ctx.policy.autoRefundUpToUsd)) {
    const res = await executeRefund(ctx, o.id, amount, input.reason);
    const [a] = await ctx.db
      .insert(schema.approvals)
      .values({
        agentId: ctx.agentId, runId: ctx.runId, kind: "refund", amountMicros: amount, details, status: "auto_approved",
        result: res, createdAt: ctx.now, decidedAt: ctx.now,
      })
      .returning();
    return { ...publicApproval(a!), message: "Refund issued." };
  }
  const [a] = await ctx.db
    .insert(schema.approvals)
    .values({ agentId: ctx.agentId, runId: ctx.runId, kind: "refund", amountMicros: amount, details, status: "pending", createdAt: ctx.now })
    .returning();
  await notifyPending(ctx, a!, `↩️ *${ctx.config.displayName}* requests a ${formatUsd(amount)} refund on order ${o.providerOrderId}: ${input.reason}`);
  return { ...publicApproval(a!), message: "Refunds above the automatic limit need the operator's approval. You will be woken when it is decided." };
}

/**
 * The operator's decision on a pending approval (from /admin or the CLI).
 * Approved spend is booked in the ledger; approved refunds are executed.
 */
export async function decideApproval(
  db: DB,
  services: Services,
  approvalId: string,
  decision: { approve: boolean; note?: string },
): Promise<Approval> {
  const [a] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, approvalId));
  if (!a) throw new Error(`Unknown approval ${approvalId}`);
  if (a.status !== "pending") throw new Error(`Approval ${approvalId} is already ${a.status}`);
  const now = new Date();

  // Claim it first so a double click can't execute twice.
  const claimed = await db
    .update(schema.approvals)
    .set({ status: decision.approve ? "approved" : "rejected", decisionNote: decision.note ?? null, decidedAt: now })
    .where(and(eq(schema.approvals.id, approvalId), eq(schema.approvals.status, "pending")))
    .returning();
  if (claimed.length === 0) throw new Error(`Approval ${approvalId} was decided concurrently`);
  if (!decision.approve) return claimed[0]!;

  let status: ApprovalStatus = "approved";
  let result: unknown = null;
  try {
    if (a.kind === "spend") {
      const d = a.details as { vendor: string; reason: string };
      await recordLedger(db, {
        agentId: a.agentId, type: "spend", amountMicros: a.amountMicros, description: `${d.vendor}: ${d.reason}`,
        ref: `approval:${a.id}`, runId: a.runId ?? undefined, occurredAt: now,
      });
    } else {
      const d = a.details as { orderId: string; reason: string };
      result = await executeRefund({ db, services, agentId: a.agentId, runId: a.runId ?? undefined }, d.orderId, a.amountMicros, d.reason);
    }
  } catch (err) {
    status = "failed";
    result = { error: err instanceof Error ? err.message : String(err) };
  }
  const [updated] = await db
    .update(schema.approvals)
    .set({ status, result })
    .where(eq(schema.approvals.id, approvalId))
    .returning();
  return updated!;
}
