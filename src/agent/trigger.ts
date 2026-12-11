export type TriggerType = "nightly" | "email" | "sale" | "refund" | "approval" | "reminder" | "manual";

export interface Trigger {
  type: TriggerType;
  /** Event data shown to the agent. Must never contain secrets. */
  payload?: Record<string, unknown>;
}

export function describeTrigger(t: Trigger): string {
  switch (t.type) {
    case "nightly": return "Nightly CEO run. Review your business and decide what to do next.";
    case "email": return "You received an email.";
    case "sale": return "You made a sale.";
    case "refund": return "A refund was processed.";
    case "approval": return "The operator decided on one of your requests.";
    case "reminder": return "A reminder you set is due.";
    case "manual": return "The operator triggered a run manually.";
  }
}
