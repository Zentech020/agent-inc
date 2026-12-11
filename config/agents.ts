import type { AgentConfigInput } from "../src/config/schema";

/**
 * The agent roster. Edit freely; validated at startup (src/config/schema.ts).
 * Money is in USD. Weeks start Monday 00:00 in `arena.timezone`.
 * Model slugs are OpenRouter ids (https://openrouter.ai/models). Verify before going live.
 */
export const arena = {
  timezone: "Europe/Amsterdam",
  /** Public base URL, used in prompts (e.g. shop link). */
  publicBaseUrl: "http://localhost:3000",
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
