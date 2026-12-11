import { and, count, desc, eq, gte, isNull, sql } from "drizzle-orm";
import type { ArenaPolicy } from "../config";
import { schema, type DB } from "../db/client";
import { withSideEffect } from "../services/audit";
import type { Services } from "../services/types";
import { ToolError } from "../tools/types";

export function agentAddress(agentId: string, domain: string): string {
  return `${agentId}@${domain}`;
}

/** Extract the bare address from "Name <a@b.c>" and lowercase it. */
export function normalizeAddress(raw: string): string {
  const m = /<([^>]+)>/.exec(raw);
  return (m?.[1] ?? raw).trim().toLowerCase();
}

/**
 * Store an inbound email. With `providerId` it is idempotent (webhook retries): `isNew` is false
 * and the existing row is returned when that email was already stored.
 */
export async function recordInbound(
  db: DB,
  e: { agentId: string; from: string; to: string; subject: string; text: string; messageId?: string; inReplyTo?: string; receivedAt?: Date; providerId?: string },
) {
  const inserted = await db
    .insert(schema.emails)
    .values({
      agentId: e.agentId, direction: "in", fromAddr: normalizeAddress(e.from), toAddr: normalizeAddress(e.to),
      subject: e.subject.slice(0, 500), text: e.text.slice(0, 50_000), messageId: e.messageId, inReplyTo: e.inReplyTo,
      providerId: e.providerId, status: "received", createdAt: e.receivedAt ?? new Date(),
    })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return { ...inserted[0], isNew: true };
  const [existing] = await db.select().from(schema.emails)
    .where(and(eq(schema.emails.direction, "in"), eq(schema.emails.providerId, e.providerId!)));
  return { ...existing!, isNew: false };
}

export async function unreadCount(db: DB, agentId: string): Promise<number> {
  const [r] = await db
    .select({ n: count() })
    .from(schema.emails)
    .where(and(eq(schema.emails.agentId, agentId), eq(schema.emails.direction, "in"), isNull(schema.emails.readAt)));
  return r?.n ?? 0;
}

export async function listEmails(db: DB, agentId: string, opts: { unreadOnly: boolean; limit: number }) {
  const where = opts.unreadOnly
    ? and(eq(schema.emails.agentId, agentId), eq(schema.emails.direction, "in"), isNull(schema.emails.readAt))
    : eq(schema.emails.agentId, agentId);
  const rows = await db.select().from(schema.emails).where(where).orderBy(desc(schema.emails.createdAt)).limit(opts.limit);
  return rows.map((r) => ({
    id: r.id, direction: r.direction, from: r.fromAddr, to: r.toAddr, subject: r.subject,
    preview: r.text.slice(0, 140), date: r.createdAt.toISOString(), read: r.direction === "out" || r.readAt !== null,
  }));
}

export async function readEmail(db: DB, agentId: string, id: string, now: Date) {
  const [r] = await db.select().from(schema.emails).where(and(eq(schema.emails.id, id), eq(schema.emails.agentId, agentId)));
  if (!r) throw new ToolError(`No email ${id} in your inbox`, "not_found");
  if (r.direction === "in" && !r.readAt) await db.update(schema.emails).set({ readAt: now }).where(eq(schema.emails.id, id));
  return { id: r.id, direction: r.direction, from: r.fromAddr, to: r.toAddr, subject: r.subject, text: r.text, date: r.createdAt.toISOString() };
}

/**
 * email_send guardrails: only to addresses that emailed this agent first, rate limited per day
 * and per recipient (rolling 24h), and every email carries an AI disclosure footer.
 */
export async function sendEmail(
  ctx: { db: DB; services: Services; policy: ArenaPolicy; agentId: string; displayName: string; runId?: string; now: Date; shopUrl: string },
  input: { to: string; subject: string; text: string; inReplyToEmailId?: string },
) {
  const to = normalizeAddress(input.to);
  const { db } = ctx;
  const [prior] = await db
    .select({ n: count() })
    .from(schema.emails)
    .where(and(eq(schema.emails.agentId, ctx.agentId), eq(schema.emails.direction, "in"), eq(schema.emails.fromAddr, to)));
  if (!prior?.n) throw new ToolError(`Refused: ${to} has never emailed you. You may only reply to people who emailed you first.`, "no_cold_outreach");

  const since = new Date(ctx.now.getTime() - 24 * 3600_000);
  const outbound = and(eq(schema.emails.agentId, ctx.agentId), eq(schema.emails.direction, "out"), gte(schema.emails.createdAt, since), sql`${schema.emails.status} <> 'failed'`);
  const [day] = await db.select({ n: count() }).from(schema.emails).where(outbound);
  if ((day?.n ?? 0) >= ctx.policy.emailsPerDay) throw new ToolError(`Refused: daily limit of ${ctx.policy.emailsPerDay} emails reached.`, "rate_limited");
  const [rcpt] = await db.select({ n: count() }).from(schema.emails).where(and(outbound, eq(schema.emails.toAddr, to)));
  if ((rcpt?.n ?? 0) >= ctx.policy.emailsPerRecipientPerDay) {
    throw new ToolError(`Refused: limit of ${ctx.policy.emailsPerRecipientPerDay} emails per day to ${to} reached.`, "rate_limited");
  }

  let inReplyTo: string | undefined;
  if (input.inReplyToEmailId) {
    const [orig] = await db.select().from(schema.emails).where(and(eq(schema.emails.id, input.inReplyToEmailId), eq(schema.emails.agentId, ctx.agentId)));
    if (!orig) throw new ToolError(`No email ${input.inReplyToEmailId} in your inbox`, "not_found");
    inReplyTo = orig.messageId ?? undefined;
  }

  const from = `${ctx.displayName} <${agentAddress(ctx.agentId, ctx.services.emailDomain)}>`;
  const text = `${input.text.trim()}\n\n--\n${ctx.displayName} is an AI agent running a shop in Agent Arena, a public experiment. Shop: ${ctx.shopUrl}`;
  const msg = { from, to, subject: input.subject, text, inReplyTo };
  try {
    const res = await withSideEffect(
      db,
      { agentId: ctx.agentId, runId: ctx.runId, service: ctx.services.email.name, action: "send_email", dryRun: ctx.services.dryRun, payload: { to, subject: input.subject } },
      () => ctx.services.email.send(msg),
    );
    const [row] = await db
      .insert(schema.emails)
      .values({
        agentId: ctx.agentId, direction: "out", fromAddr: agentAddress(ctx.agentId, ctx.services.emailDomain), toAddr: to,
        subject: input.subject, text, messageId: res.messageId, inReplyTo, providerId: res.providerId,
        status: ctx.services.dryRun ? "mocked" : "sent", createdAt: ctx.now,
      })
      .returning({ id: schema.emails.id });
    return { ok: true, id: row!.id, to, dryRun: ctx.services.dryRun };
  } catch (err) {
    await db.insert(schema.emails).values({
      agentId: ctx.agentId, direction: "out", fromAddr: agentAddress(ctx.agentId, ctx.services.emailDomain), toAddr: to,
      subject: input.subject, text, inReplyTo, status: "failed", createdAt: ctx.now,
    });
    throw err;
  }
}
