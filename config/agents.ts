import type { AgentConfigInput } from "../src/config/schema";

/**
 * The agent roster. Edit freely; validated at startup (src/config/schema.ts).
 * Money is in USD. Weeks start Monday 00:00 in `arena.timezone`.
 * Model slugs are OpenRouter ids (https://openrouter.ai/models). Verify before going live.
 */
export const arena = {
  timezone: "Europe/Amsterdam",
  /** Public base URL, used in prompts (e.g. shop link). Overridden by PUBLIC_BASE_URL. */
  publicBaseUrl: "http://localhost:3000",
  /** Guardrails enforced in code. All amounts USD. */
  policy: {
    /** request_spend below this is auto-approved (if within the weekly spend budget). */
    autoApproveSpendBelowUsd: 5,
    /** refund up to and including this is executed automatically. */
    autoRefundUpToUsd: 10,
    /** email_send limits (rolling 24 hours). */
    emailsPerDay: 10,
    emailsPerRecipientPerDay: 3,
    /** set_reminder limits. */
    reminderMinLeadMinutes: 30,
    reminderMaxDays: 30,
    maxPendingReminders: 10,
    /** Emails, sales and refunds wake the agent after this quiet period, so bursts become one run. */
    eventWakeDebounceMinutes: 5,
    /** Max event-triggered runs per agent per 24h. Beyond that, events wait for the nightly run. */
    maxEventRunsPerDay: 12,
    /** product limits. */
    productMinPriceUsd: 1,
    productMaxPriceUsd: 500,
    maxActiveProducts: 20,
  },
};

export const agents: AgentConfigInput[] = [
  {
    id: "claude",
    displayName: "Claude",
    model: "anthropic/claude-sonnet-5.5",
    weeklyTokenBudgetUsd: 10,
    weeklySpendBudgetUsd: 5,
    // Nightly CEO run (cron, in arena.timezone). Staggered per agent.
    wakeSchedule: "0 1 * * *",
  },
  {
    id: "gpt",
    displayName: "GPT",
    model: "openai/gpt-5.5",
    weeklyTokenBudgetUsd: 10,
    weeklySpendBudgetUsd: 5,
    wakeSchedule: "0 2 * * *",
  },
  {
    id: "gemini",
    displayName: "Gemini",
    model: "google/gemini-3-pro",
    weeklyTokenBudgetUsd: 10,
    weeklySpendBudgetUsd: 5,
    wakeSchedule: "0 3 * * *",
  },
];
