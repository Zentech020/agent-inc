import { z } from "zod";
import { agents as rawAgents, arena as rawArena } from "../../config/agents";
import { agentConfigSchema, type AgentConfig } from "./schema";

const policySchema = z.object({
  autoApproveSpendBelowUsd: z.number().min(0),
  autoRefundUpToUsd: z.number().min(0),
  emailsPerDay: z.number().int().min(0),
  emailsPerRecipientPerDay: z.number().int().min(0),
  reminderMinLeadMinutes: z.number().min(0),
  reminderMaxDays: z.number().positive(),
  maxPendingReminders: z.number().int().min(0),
  eventWakeDebounceMinutes: z.number().int().min(1),
  maxEventRunsPerDay: z.number().int().min(1),
  productMinPriceUsd: z.number().min(0.5),
  productMaxPriceUsd: z.number().positive(),
  maxActiveProducts: z.number().int().positive(),
});
export type ArenaPolicy = z.infer<typeof policySchema>;

const arenaSchema = z.object({
  timezone: z.string().default("Europe/Amsterdam"),
  publicBaseUrl: z.string().url(),
  policy: policySchema,
});

const parsedArena = arenaSchema.parse(rawArena);
export const arena = { ...parsedArena, publicBaseUrl: process.env.PUBLIC_BASE_URL ?? parsedArena.publicBaseUrl };

const parsed = z.array(agentConfigSchema).parse(rawAgents);
const ids = new Set<string>();
for (const a of parsed) {
  if (ids.has(a.id)) throw new Error(`Duplicate agent id in config: ${a.id}`);
  ids.add(a.id);
}

export const agentConfigs: readonly AgentConfig[] = parsed;

export function getAgentConfig(id: string): AgentConfig {
  const a = parsed.find((x) => x.id === id);
  if (!a) throw new Error(`Unknown agent "${id}". Known: ${[...ids].join(", ")}`);
  return a;
}

export type { AgentConfig } from "./schema";
