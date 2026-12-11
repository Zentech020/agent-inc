import { Inngest } from "inngest";
import type { Trigger } from "../agent/trigger";
import type { EventPublisher } from "../events/publisher";
import { agentWake, businessEvent, reminderScheduled } from "./events";

/**
 * Inngest client. Locally, set INNGEST_DEV=1 and run the dev server (npx inngest-cli dev).
 * In production it reads INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY from the environment.
 */
export const inngest = new Inngest({ id: "agent-arena" });

export class InngestPublisher implements EventPublisher {
  async wake(agentId: string, trigger: Trigger) {
    await inngest.send(agentWake.create({ agentId, trigger }));
  }
  async businessEvent(agentId: string, kind: "email" | "sale" | "refund", payload: Record<string, unknown>) {
    await inngest.send(businessEvent.create({ agentId, kind, payload }));
  }
  async reminderScheduled(r: { agentId: string; reminderId: string; dueAt: Date }) {
    await inngest.send(reminderScheduled.create({ agentId: r.agentId, reminderId: r.reminderId, dueAt: r.dueAt.toISOString() }));
  }
}
