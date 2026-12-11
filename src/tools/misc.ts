import { and, count, eq } from "drizzle-orm";
import { z } from "zod";
import { schema } from "../db/client";
import { defineTool, ToolError } from "./types";

export const setReminder = defineTool({
  name: "set_reminder",
  description: "Schedule a wake-up for yourself at a future time with a note (e.g. 'review experiment results'). Each wake-up costs tokens, so use them deliberately.",
  input: z.object({
    at: z.string().datetime({ offset: true }).describe("ISO 8601 time with offset, e.g. 2026-12-14T09:00:00+01:00"),
    note: z.string().min(3).max(500),
  }),
  async handler({ at, note }, ctx) {
    const now = ctx.clock.now();
    const due = new Date(at);
    const p = ctx.policy;
    if (due.getTime() < now.getTime() + p.reminderMinLeadMinutes * 60_000) {
      throw new ToolError(`Reminders must be at least ${p.reminderMinLeadMinutes} minutes in the future.`, "too_soon");
    }
    if (due.getTime() > now.getTime() + p.reminderMaxDays * 86_400_000) {
      throw new ToolError(`Reminders can be at most ${p.reminderMaxDays} days ahead.`, "too_far");
    }
    const [pending] = await ctx.db
      .select({ n: count() })
      .from(schema.reminders)
      .where(and(eq(schema.reminders.agentId, ctx.agentId), eq(schema.reminders.status, "pending")));
    if ((pending?.n ?? 0) >= p.maxPendingReminders) {
      throw new ToolError(`You already have ${pending?.n} pending reminders (max ${p.maxPendingReminders}).`, "limit");
    }
    const [r] = await ctx.db
      .insert(schema.reminders)
      .values({ agentId: ctx.agentId, dueAt: due, note, runId: ctx.runId, createdAt: now })
      .returning();
    await ctx.services.scheduler.scheduleReminder({ reminderId: r!.id, agentId: ctx.agentId, dueAt: due });
    return { ok: true, id: r!.id, dueAt: due.toISOString() };
  },
});

export const draftPost = defineTool({
  name: "draft_post",
  description:
    "Draft a tweet (one part) or a thread (several parts) for the human operator to review. Nothing is posted automatically.",
  input: z.object({
    parts: z.array(z.string().min(1).max(280)).min(1).max(10),
    note: z.string().max(500).optional().describe("Context for the operator"),
  }),
  async handler({ parts, note }, ctx) {
    const [d] = await ctx.db
      .insert(schema.postDrafts)
      .values({ agentId: ctx.agentId, runId: ctx.runId, parts, note, createdAt: ctx.clock.now() })
      .returning({ id: schema.postDrafts.id });
    return { ok: true, id: d!.id, status: "pending_review" };
  },
});
