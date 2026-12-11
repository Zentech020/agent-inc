import "dotenv/config";
import { Command } from "commander";
import { arena, agentConfigs, getAgentConfig } from "../src/config";
import { consoleLogger } from "../src/agent/consoleLogger";
import { runAgent } from "../src/agent/loop";
import { ensureAgent, setAgentKill, setGlobalKill, resolveAgentConfig } from "../src/agent/state";
import type { Trigger, TriggerType } from "../src/agent/trigger";
import { desc, eq } from "drizzle-orm";
import { createDb, schema, type DbHandle } from "../src/db/client";
import { agentAddress } from "../src/email/inbox";
import { decideAndWake, handleInboundEmail, handleOrderPaid, PublisherScheduler, triggerManualRun } from "../src/events/handlers";
import { MemoryPublisher, type EventPublisher } from "../src/events/publisher";
import { InngestPublisher } from "../src/inngest/client";
import { formatUsd } from "../src/lib/money";
import { renderTranscript } from "../src/replay/transcript";
import { runDoctor } from "../src/ops/doctor";
import { createServices } from "../src/services";
import { getScorecard } from "../src/ledger/scorecard";
import { demoProvider } from "../src/llm/demoScript";
import { OpenRouterProvider } from "../src/llm/openrouter";
import type { ModelProvider } from "../src/llm/types";

const program = new Command().name("arena").description("agent-arena CLI");

/** Publish to Inngest when it's configured (dev server or event key); otherwise only record locally. */
function cliPublisher(): EventPublisher {
  if (process.env.INNGEST_DEV || process.env.INNGEST_EVENT_KEY) return new InngestPublisher();
  console.warn("(Inngest not configured: set INNGEST_DEV=1 or INNGEST_EVENT_KEY to wake agents. Event not sent.)");
  return new MemoryPublisher();
}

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
      const services = createServices({ dryRun, publicBaseUrl: arena.publicBaseUrl, scheduler: new PublisherScheduler(cliPublisher()) });
      const r = await runAgent(cfg.id, trigger, { db, provider, dryRun, services, logger: consoleLogger });
      process.exitCode = r.status === "failed" ? 1 : 0;
    });
  });

program
  .command("doctor")
  .description("Check keys, connectivity and model slugs (read-only)")
  .option("--slack-test", "also send a test message to Slack")
  .action((opts: { slackTest?: boolean }) =>
    withDb(async ({ db }) => {
      const checks = await runDoctor({ env: process.env, db, agents: agentConfigs, publicBaseUrl: arena.publicBaseUrl, slackTest: opts.slackTest });
      const icon = { ok: "✓", warn: "!", fail: "✗", skip: "-" } as const;
      const width = Math.max(...checks.map((c) => c.name.length));
      for (const c of checks) console.log(`${icon[c.status]} ${c.name.padEnd(width)}  ${c.detail}`);
      const failed = checks.filter((c) => c.status === "fail").length;
      console.log(failed ? `\n${failed} check(s) failed.` : "\nAll required checks passed.");
      process.exitCode = failed ? 1 : 0;
    }),
  );

program
  .command("scorecard")
  .requiredOption("-a, --agent <id>")
  .action((opts: { agent: string }) =>
    withDb(async ({ db }) => {
      const cfg = getAgentConfig(opts.agent);
      await ensureAgent(db, cfg);
      console.log(JSON.stringify(await getScorecard(db, await resolveAgentConfig(db, cfg.id), new Date(), arena.timezone), null, 2));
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

program
  .command("runs")
  .description("List recent runs")
  .option("-a, --agent <id>")
  .option("-n, --limit <n>", "how many", "20")
  .action((opts: { agent?: string; limit: string }) =>
    withDb(async ({ db }) => {
      const rows = await db.select().from(schema.runs)
        .where(opts.agent ? eq(schema.runs.agentId, opts.agent) : undefined)
        .orderBy(desc(schema.runs.startedAt)).limit(Number(opts.limit));
      for (const r of rows) {
        console.log(`${r.id}  ${r.startedAt.toISOString().slice(0, 16)}  ${r.agentId.padEnd(8)} ${r.triggerType.padEnd(9)} ${r.status.padEnd(9)} ${String(r.steps).padStart(2)} steps  ${formatUsd(r.costMicros, 4)}  ${r.stopReason ?? ""}`);
      }
    }),
  );

program
  .command("replay <runId>")
  .description("Print a run as a readable transcript")
  .option("--full", "do not truncate tool inputs/outputs")
  .action((runId: string, opts: { full?: boolean }) =>
    withDb(async ({ db }) => {
      process.stdout.write(await renderTranscript(db, runId, opts));
    }),
  );

program
  .command("approvals")
  .description("List pending approvals")
  .action(() =>
    withDb(async ({ db }) => {
      const rows = await db.select().from(schema.approvals).where(eq(schema.approvals.status, "pending")).orderBy(desc(schema.approvals.createdAt));
      if (!rows.length) console.log("No pending approvals.");
      for (const a of rows) console.log(`${a.id}  ${a.agentId}  ${a.kind}  ${formatUsd(a.amountMicros)}  ${JSON.stringify(a.details)}`);
    }),
  );

program
  .command("approve <approvalId>")
  .description("Approve (or --reject) a pending approval")
  .option("--reject")
  .option("--note <text>")
  .action((id: string, opts: { reject?: boolean; note?: string }) =>
    withDb(async ({ db }) => {
      const pub = cliPublisher();
      const services = createServices({ dryRun: process.env.DRY_RUN !== "false", publicBaseUrl: arena.publicBaseUrl, scheduler: new PublisherScheduler(pub) });
      const a = await decideAndWake(db, services, pub, id, { approve: !opts.reject, note: opts.note });
      console.log(`${a.id} → ${a.status}${a.result ? ` ${JSON.stringify(a.result)}` : ""}`);
      if (a.wakeError) console.log(`Could not wake the agent: ${a.wakeError}`);
    }),
  );

program
  .command("wake")
  .description("Trigger a run now through Inngest (like the admin button)")
  .requiredOption("-a, --agent <id>")
  .option("--note <text>", "note for the agent")
  .action(async (opts: { agent: string; note?: string }) => {
    getAgentConfig(opts.agent);
    await triggerManualRun(cliPublisher(), opts.agent, opts.note);
    console.log(`Wake event sent for ${opts.agent}`);
  });

const simulate = program.command("simulate").description("Insert test events (dry-run testing)");

simulate
  .command("sale")
  .requiredOption("-a, --agent <id>")
  .option("--product <id>", "product id (default: newest active)")
  .option("--email <email>", "buyer email", "buyer@example.com")
  .action((opts: { agent: string; product?: string; email: string }) =>
    withDb(async ({ db }) => {
      const [p] = opts.product
        ? await db.select().from(schema.products).where(eq(schema.products.id, opts.product))
        : await db.select().from(schema.products).where(eq(schema.products.agentId, opts.agent)).orderBy(desc(schema.products.createdAt)).limit(1);
      if (!p) throw new Error("No product found");
      const r = await handleOrderPaid(db, cliPublisher(), {
        agentId: opts.agent, provider: "simulated", providerOrderId: `sim_${Date.now()}`, productId: p.id,
        customerEmail: opts.email, amountMicros: p.priceMicros,
      });
      console.log(`Order ${r.orderId}: ${p.name} ${formatUsd(p.priceMicros)}`);
    }),
  );

simulate
  .command("email")
  .requiredOption("-a, --agent <id>")
  .requiredOption("--from <email>")
  .requiredOption("--subject <s>")
  .requiredOption("--text <t>")
  .action((opts: { agent: string; from: string; subject: string; text: string }) =>
    withDb(async ({ db }) => {
      await ensureAgent(db, getAgentConfig(opts.agent));
      const e = await handleInboundEmail(db, cliPublisher(), {
        agentId: opts.agent, from: opts.from, to: agentAddress(opts.agent, process.env.EMAIL_DOMAIN ?? "agents.example.com"),
        subject: opts.subject, text: opts.text, messageId: `<sim-${Date.now()}@local>`,
      });
      console.log(`Email ${e.id} stored`);
    }),
  );

program.parseAsync().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
