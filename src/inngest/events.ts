import { eventType } from "inngest";
import { z } from "zod";

const agentId = z.string().regex(/^[a-z0-9-]{2,32}$/);
const trigger = z.object({
  type: z.enum(["nightly", "email", "sale", "refund", "approval", "reminder", "manual"]),
  payload: z.record(z.string(), z.unknown()).optional(),
});

/** Start a run for an agent. Every wake source ends up here. */
export const agentWake = eventType("arena/agent.wake", { schema: z.object({ agentId, trigger }) });

/** Emitted when a run ends (any status); runs waiting for the agent's lock listen for it. */
export const runFinished = eventType("arena/run.finished", {
  schema: z.object({ agentId, runId: z.string().nullable(), status: z.string() }),
});

export const reminderScheduled = eventType("arena/reminder.scheduled", {
  schema: z.object({ agentId, reminderId: z.string(), dueAt: z.string() }),
});

/**
 * Business events that wake an agent. They go through a debounced forwarder so a burst
 * (ten emails, five sales) becomes one run, with a daily cap.
 */
export const businessEvent = eventType("arena/business.event", {
  schema: z.object({
    agentId,
    kind: z.enum(["email", "sale", "refund"]),
    payload: z.record(z.string(), z.unknown()),
  }),
});
