import { sql } from "drizzle-orm";
import type { AgentConfig } from "../config/schema";
import type { DB } from "../db/client";
import { polarClient } from "../integrations/polar";
import { resendClient } from "../integrations/resend";
import { missingLiveEnv } from "../services";
import { adminPassword } from "../web/auth";

/**
 * `pnpm arena doctor`: checks keys, connectivity and that every agent's model exists on OpenRouter
 * and supports tool calling. Read-only (no emails, products or messages are created) unless
 * `slackTest` is set.
 */

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export interface Check { name: string; status: CheckStatus; detail: string }

interface OpenRouterModel {
  id: string;
  context_length?: number;
  supported_parameters?: string[];
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
}

const perMillion = (p?: string) => (p === undefined ? "?" : `$${(Number(p) * 1e6).toFixed(2)}`);

/** Does each agent's model exist on OpenRouter and support tools? */
export function checkModels(models: OpenRouterModel[], agents: readonly AgentConfig[]): Check[] {
  const byId = new Map(models.map((m) => [m.id, m]));
  return agents.map((a) => {
    const m = byId.get(a.model);
    if (!m) {
      const prefix = a.model.split("/")[0] ?? "";
      const near = models.filter((x) => x.id.startsWith(`${prefix}/`)).map((x) => x.id).slice(0, 8);
      return { name: `model ${a.id}`, status: "fail", detail: `${a.model} not found on OpenRouter.${near.length ? ` Some ${prefix} models: ${near.join(", ")}` : ""}` };
    }
    if (m.supported_parameters && !m.supported_parameters.includes("tools")) {
      return { name: `model ${a.id}`, status: "fail", detail: `${a.model} does not support tool calling` };
    }
    const p = m.pricing ?? {};
    return {
      name: `model ${a.id}`, status: "ok",
      detail: `${a.model}: ${perMillion(p.prompt)} in / ${perMillion(p.completion)} out per 1M tokens${p.input_cache_read ? `, cached ${perMillion(p.input_cache_read)}` : ""}${m.context_length ? `, ${Math.round(m.context_length / 1000)}K context` : ""}`,
    };
  });
}

async function attempt(name: string, fn: () => Promise<Omit<Check, "name">>): Promise<Check> {
  try {
    return { name, ...(await fn()) };
  } catch (e) {
    return { name, status: "fail", detail: e instanceof Error ? e.message : String(e) };
  }
}

export async function runDoctor(opts: {
  env: NodeJS.ProcessEnv;
  db: DB;
  agents: readonly AgentConfig[];
  publicBaseUrl: string;
  fetch?: typeof fetch;
  slackTest?: boolean;
}): Promise<Check[]> {
  const { env } = opts;
  const f = opts.fetch ?? fetch;
  const live = env.DRY_RUN === "false";
  const checks: Check[] = [];

  checks.push({ name: "mode", status: live ? "warn" : "ok", detail: live ? "LIVE: real payments, emails and Slack messages" : "dry run: external side effects are mocked" });
  const missing = missingLiveEnv(env);
  checks.push({
    name: "live env", status: missing.length ? (live ? "fail" : "warn") : "ok",
    detail: missing.length ? `missing ${missing.join(", ")}` : "all live-mode variables set",
  });
  checks.push({
    name: "public url", status: /^https:\/\//.test(opts.publicBaseUrl) ? "ok" : live ? "fail" : "warn",
    detail: opts.publicBaseUrl,
  });
  checks.push({ name: "admin", status: adminPassword(env) ? "ok" : "warn", detail: adminPassword(env) ? "ADMIN_PASSWORD set" : "ADMIN_PASSWORD unset or shorter than 12: /admin is closed" });
  const inngestOk = !!env.INNGEST_DEV || (!!env.INNGEST_EVENT_KEY && !!env.INNGEST_SIGNING_KEY);
  checks.push({
    name: "inngest", status: inngestOk ? "ok" : live ? "fail" : "warn",
    detail: env.INNGEST_DEV ? "dev server (INNGEST_DEV)" : inngestOk ? "event and signing keys set" : "set INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY (or INNGEST_DEV=1 locally)",
  });

  checks.push(await attempt("database", async () => {
    await opts.db.execute(sql`select 1`);
    return { status: "ok", detail: env.DATABASE_URL?.startsWith("postgres") ? "Postgres reachable" : `PGlite (${env.DATABASE_URL ?? "default"})` };
  }));

  if (env.OPENROUTER_API_KEY) {
    const auth = { authorization: `Bearer ${env.OPENROUTER_API_KEY}` };
    checks.push(await attempt("openrouter key", async () => {
      const r = await f("https://openrouter.ai/api/v1/key", { headers: auth, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return { status: "fail", detail: `HTTP ${r.status}` };
      const d = ((await r.json()) as { data?: { usage?: number; limit?: number | null } }).data ?? {};
      return { status: "ok", detail: `valid; usage $${(d.usage ?? 0).toFixed(2)}${d.limit != null ? ` of $${d.limit} limit` : ", no key limit"}` };
    }));
    try {
      const r = await f("https://openrouter.ai/api/v1/models", { headers: auth, signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      checks.push(...checkModels(((await r.json()) as { data: OpenRouterModel[] }).data, opts.agents));
    } catch (e) {
      checks.push({ name: "models", status: "fail", detail: `could not list OpenRouter models: ${e instanceof Error ? e.message : e}` });
    }
  } else {
    checks.push({ name: "openrouter key", status: "fail", detail: "OPENROUTER_API_KEY not set" });
  }

  checks.push({ name: "tavily", status: env.TAVILY_API_KEY ? "ok" : live ? "fail" : "warn", detail: env.TAVILY_API_KEY ? "key set (not called: each search costs a credit)" : "TAVILY_API_KEY not set: search is mocked" });

  if (env.POLAR_ACCESS_TOKEN) {
    checks.push(await attempt("polar", async () => {
      const polar = polarClient({ accessToken: env.POLAR_ACCESS_TOKEN!, server: env.POLAR_SERVER, organizationId: env.POLAR_ORGANIZATION_ID });
      const list = await polar.products.list({ limit: 1 });
      const server = env.POLAR_SERVER === "production" ? "production" : "sandbox";
      return { status: server === "sandbox" && live ? "warn" : "ok", detail: `token valid on ${server}; ${list.pagination?.total_count ?? "?"} products${server === "sandbox" ? " (sandbox: no real payments)" : ""}` };
    }));
  } else checks.push({ name: "polar", status: live ? "fail" : "skip", detail: "POLAR_ACCESS_TOKEN not set" });
  checks.push({ name: "polar webhook", status: env.POLAR_WEBHOOK_SECRET ? "ok" : live ? "fail" : "skip", detail: env.POLAR_WEBHOOK_SECRET ? `secret set; endpoint ${opts.publicBaseUrl}/api/webhooks/polar` : "POLAR_WEBHOOK_SECRET not set: sales won't be recorded" });

  if (env.RESEND_API_KEY) {
    checks.push(await attempt("resend", async () => {
      const r = await resendClient(env.RESEND_API_KEY!).domains.list();
      if (r.error) return { status: "fail", detail: `${r.error.name}: ${r.error.message}` };
      const want = (env.EMAIL_DOMAIN ?? "").toLowerCase();
      const d = r.data.data.find((x) => x.name.toLowerCase() === want);
      if (!d) return { status: "fail", detail: `domain ${want || "(EMAIL_DOMAIN unset)"} not in Resend; found: ${r.data.data.map((x) => x.name).join(", ") || "none"}` };
      const ok = d.status === "verified" && d.capabilities.sending === "enabled" && d.capabilities.receiving === "enabled";
      return { status: ok ? "ok" : "fail", detail: `${d.name}: ${d.status}, sending ${d.capabilities.sending}, receiving ${d.capabilities.receiving}` };
    }));
  } else checks.push({ name: "resend", status: live ? "fail" : "skip", detail: "RESEND_API_KEY not set" });
  checks.push({ name: "resend webhook", status: env.RESEND_WEBHOOK_SECRET ? "ok" : live ? "fail" : "skip", detail: env.RESEND_WEBHOOK_SECRET ? `secret set; endpoint ${opts.publicBaseUrl}/api/webhooks/resend` : "RESEND_WEBHOOK_SECRET not set: agents can't receive email" });

  if (env.SLACK_WEBHOOK_URL) {
    const valid = /^https:\/\/hooks\.slack\.com\//.test(env.SLACK_WEBHOOK_URL);
    if (!valid) checks.push({ name: "slack", status: "fail", detail: "SLACK_WEBHOOK_URL must start with https://hooks.slack.com/" });
    else if (opts.slackTest) {
      checks.push(await attempt("slack", async () => {
        const r = await f(env.SLACK_WEBHOOK_URL!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Agent Arena: test message from `arena doctor`." }) });
        return r.ok ? { status: "ok", detail: "test message sent" } : { status: "fail", detail: `HTTP ${r.status}` };
      }));
    } else checks.push({ name: "slack", status: "ok", detail: "webhook URL set (use --slack-test to send a test message)" });
  } else checks.push({ name: "slack", status: live ? "fail" : "skip", detail: "SLACK_WEBHOOK_URL not set" });

  return checks;
}
