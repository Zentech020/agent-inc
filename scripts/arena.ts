import "dotenv/config";
import { Command } from "commander";
import { arena, agentConfigs, getAgentConfig } from "../src/config";
import { consoleLogger } from "../src/agent/consoleLogger";
import { runAgent } from "../src/agent/loop";
import { ensureAgent, setAgentKill, setGlobalKill } from "../src/agent/state";
import type { Trigger, TriggerType } from "../src/agent/trigger";
import { createDb, type DbHandle } from "../src/db/client";
import { getScorecard } from "../src/ledger/scorecard";
import { demoProvider } from "../src/llm/demoScript";
import { OpenRouterProvider } from "../src/llm/openrouter";
import type { ModelProvider } from "../src/llm/types";

const program = new Command().name("arena").description("agent-arena CLI");

async function withDb<T>(fn: (h: DbHandle) => Promise<T>): Promise<T> {
  const h = await createDb();
  await h.migrate();
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

program
  .command("migrate")
  .description("Apply database migrations")
  .action(() => withDb(async (h) => console.log(`Migrated (${h.kind}).`)));

program
  .command("run")
  .description("Run one agent once")
  .requiredOption("-a, --agent <id>", `agent id (${agentConfigs.map((a) => a.id).join(", ")})`)
  .option("-t, --trigger <type>", "nightly | email | sale | refund | approval | reminder | manual", "manual")
  .option("-p, --payload <json>", "trigger payload as JSON", "{}")
  .option("--mock-llm", "use the scripted demo model instead of OpenRouter (no API key needed)")
  .option("--live", "disable dry-run (real external side effects). Default: DRY_RUN env, else dry-run.")
  .action(async (opts: { agent: string; trigger: TriggerType; payload: string; mockLlm?: boolean; live?: boolean }) => {
    const cfg = getAgentConfig(opts.agent);
    const dryRun = opts.live ? false : process.env.DRY_RUN !== "false";
    let provider: ModelProvider;
    if (opts.mockLlm) provider = demoProvider();
    else {
      const key = process.env.OPENROUTER_API_KEY;
      if (!key) throw new Error("OPENROUTER_API_KEY is not set. Use --mock-llm for an offline run.");
      provider = new OpenRouterProvider(key, { appUrl: arena.publicBaseUrl });
    }
    const trigger: Trigger = { type: opts.trigger, payload: JSON.parse(opts.payload) };
    await withDb(async ({ db }) => {
      const r = await runAgent(cfg.id, trigger, { db, provider, dryRun, logger: consoleLogger });
      process.exitCode = r.status === "failed" ? 1 : 0;
    });
  });

program
  .command("scorecard")
  .requiredOption("-a, --agent <id>")
  .action((opts: { agent: string }) =>
    withDb(async ({ db }) => {
      const cfg = getAgentConfig(opts.agent);
      await ensureAgent(db, cfg);
      console.log(JSON.stringify(await getScorecard(db, cfg, new Date(), arena.timezone), null, 2));
    }),
  );

program
  .command("kill")
  .description("Set a kill switch (agent or global)")
  .option("-a, --agent <id>", "agent id; omit for the global switch")
  .option("--off", "turn the switch off")
  .action((opts: { agent?: string; off?: boolean }) =>
    withDb(async ({ db }) => {
      const on = !opts.off;
      if (opts.agent) {
        await ensureAgent(db, getAgentConfig(opts.agent));
        await setAgentKill(db, opts.agent, on);
      } else await setGlobalKill(db, on);
      console.log(`${opts.agent ?? "global"} kill switch ${on ? "ON" : "off"}`);
    }),
  );

program.parseAsync().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
