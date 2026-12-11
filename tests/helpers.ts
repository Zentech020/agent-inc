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

import { arena } from "../src/config";
import type { ArenaPolicy } from "../src/config";
import { ensureAgent, killState } from "../src/agent/state";
import { MockCommerce, MockEmail, MockFetcher, MockNotifier, MockScheduler, MockSearch } from "../src/services/mocks";
import type { Services } from "../src/services/types";
import type { ToolContext } from "../src/tools/types";

export type TestServices = Services & {
  search: MockSearch; email: MockEmail; notifier: MockNotifier; commerce: MockCommerce; scheduler: MockScheduler;
};

export function testServices(): TestServices {
  return {
    dryRun: true,
    search: new MockSearch(),
    fetcher: new MockFetcher(),
    email: new MockEmail(),
    notifier: new MockNotifier(),
    commerce: new MockCommerce("http://x"),
    scheduler: new MockScheduler(),
    emailDomain: "agents.test",
    publicBaseUrl: "http://x",
  };
}

export const testPolicy: ArenaPolicy = { ...arena.policy };

/** A ToolContext for calling tools/handlers directly. Creates the agent row. */
export async function toolCtx(
  h: DbHandle,
  over: { config?: AgentConfig; services?: TestServices; policy?: ArenaPolicy; clock?: Clock; runId?: string } = {},
): Promise<ToolContext & { services: TestServices; ended: { summary: string | null } }> {
  const config = over.config ?? testConfig();
  await ensureAgent(h.db, config);
  const ended = { summary: null as string | null };
  return {
    agentId: config.id,
    runId: over.runId ?? "00000000-0000-0000-0000-000000000000",
    config,
    db: h.db,
    clock: over.clock ?? fixedClock("2026-12-11T20:00:00Z"),
    dryRun: true,
    tz: TZ,
    services: over.services ?? testServices(),
    shopUrl: `http://x/shop/${config.id}`,
    policy: over.policy ?? testPolicy,
    isKilled: async () => (await killState(h.db, config.id)).killed,
    endRun: (s) => { ended.summary = s; },
    ended,
  };
}
