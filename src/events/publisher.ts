import type { Trigger } from "../agent/trigger";

/** Sends events that wake agents. Inngest in production; in-memory for tests and offline CLI use. */
export interface EventPublisher {
  wake(agentId: string, trigger: Trigger): Promise<void>;
  businessEvent(agentId: string, kind: "email" | "sale" | "refund", payload: Record<string, unknown>): Promise<void>;
  reminderScheduled(r: { agentId: string; reminderId: string; dueAt: Date }): Promise<void>;
}

export class MemoryPublisher implements EventPublisher {
  readonly events: { name: string; data: unknown }[] = [];
  async wake(agentId: string, trigger: Trigger) {
    this.events.push({ name: "arena/agent.wake", data: { agentId, trigger } });
  }
  async businessEvent(agentId: string, kind: "email" | "sale" | "refund", payload: Record<string, unknown>) {
    this.events.push({ name: "arena/business.event", data: { agentId, kind, payload } });
  }
  async reminderScheduled(r: { agentId: string; reminderId: string; dueAt: Date }) {
    this.events.push({ name: "arena/reminder.scheduled", data: { ...r, dueAt: r.dueAt.toISOString() } });
  }
}
