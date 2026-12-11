import { z } from "zod";
import { agents as rawAgents, arena as rawArena } from "../../config/agents";
import { agentConfigSchema, type AgentConfig } from "./schema";

const arenaSchema = z.object({
  timezone: z.string().default("Europe/Amsterdam"),
  publicBaseUrl: z.string().url(),
});

export const arena = arenaSchema.parse(rawArena);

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
