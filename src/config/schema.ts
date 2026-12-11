import { z } from "zod";

export const agentConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{2,32}$/, "lowercase letters, digits, dashes"),
  displayName: z.string().min(1),
  model: z.string().min(3),
  weeklyTokenBudgetUsd: z.number().positive(),
  weeklySpendBudgetUsd: z.number().min(0),
  wakeSchedule: z.string().min(9),
  limits: z
    .object({
      maxSteps: z.number().int().positive().default(40),
      /** Prompt + completion tokens summed over all model calls in one run. */
      maxTokensPerRun: z.number().int().positive().default(600_000),
      /** Optional extra cap on model cost per run. */
      maxRunCostUsd: z.number().positive().optional(),
      /** max_tokens for each completion. */
      maxOutputTokens: z.number().int().positive().default(4096),
      /** Approximate token size of prior-run history sent each run. */
      historyWindowTokens: z.number().int().positive().default(30_000),
    })
    .prefault({}),
});

export type AgentConfigInput = z.input<typeof agentConfigSchema>;
export type AgentConfig = z.output<typeof agentConfigSchema>;
