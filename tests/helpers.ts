import { agentConfigSchema, type AgentConfig, type AgentConfigInput } from "../src/config/schema";
import { createDb, type DbHandle } from "../src/db/client";
import type { Clock } from "../src/lib/clock";

export async function testDb(): Promise<DbHandle> {
  const h = await createDb("pglite:memory");
  await h.migrate();
  return h;
}

export function testConfig(over: Partial<AgentConfigInput> = {}): AgentConfig {
  return agentConfigSchema.parse({
    id: "test",
    displayName: "Test",
    model: "test/model",
    weeklyTokenBudgetUsd: 10,
    weeklySpendBudgetUsd: 5,
    wakeSchedule: "0 1 * * *",
    ...over,
  });
}

export function fixedClock(iso: string): Clock & { set(iso: string): void } {
  let t = new Date(iso);
  return { now: () => new Date(t), set: (s) => { t = new Date(s); } };
}

export const TZ = "Europe/Amsterdam";
