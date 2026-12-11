import { PolarCommerce, polarClient } from "../integrations/polar";
import { ResendEmail, resendClient } from "../integrations/resend";
import { HttpFetcher } from "./fetcher";
import { MockCommerce, MockEmail, MockNotifier, MockScheduler, MockSearch } from "./mocks";
import { SlackNotifier } from "./slack";
import { TavilySearch } from "./tavily";
import type { Scheduler, Services } from "./types";

export type { Services } from "./types";

/** Environment variables live mode cannot run without. */
export const LIVE_REQUIRED_ENV = [
  "TAVILY_API_KEY", "POLAR_ACCESS_TOKEN", "RESEND_API_KEY", "EMAIL_DOMAIN", "SLACK_WEBHOOK_URL", "PUBLIC_BASE_URL",
] as const;

export type Env = Record<string, string | undefined>;

export function missingLiveEnv(env: Env): string[] {
  return LIVE_REQUIRED_ENV.filter((k) => !env[k]);
}

/**
 * Build the service container. In dry-run, everything with external side effects
 * (commerce, email, Slack) is mocked; read-only services (search, fetch) stay real when configured.
 * Live mode uses Polar, Resend, Slack and Tavily and refuses to start with any of them missing.
 */
export function createServices(opts: {
  dryRun: boolean;
  publicBaseUrl: string;
  env?: Env;
  /** Wakes the agent for reminders (Inngest). Required in live mode. */
  scheduler?: Scheduler;
}): Services {
  const env = opts.env ?? process.env;
  if (opts.dryRun) {
    return {
      dryRun: true,
      search: env.TAVILY_API_KEY ? new TavilySearch(env.TAVILY_API_KEY) : new MockSearch(),
      fetcher: new HttpFetcher(),
      email: new MockEmail(),
      notifier: new MockNotifier(),
      commerce: new MockCommerce(opts.publicBaseUrl),
      scheduler: opts.scheduler ?? new MockScheduler(),
      emailDomain: env.EMAIL_DOMAIN ?? "agents.example.com",
      publicBaseUrl: opts.publicBaseUrl,
    };
  }

  const missing = missingLiveEnv(env);
  if (missing.length) throw new Error(`Live mode needs ${missing.join(", ")} (or set DRY_RUN=true). Run \`pnpm arena doctor\` to check.`);
  if (!/^https:\/\//.test(opts.publicBaseUrl)) throw new Error(`Live mode needs an https PUBLIC_BASE_URL (got ${opts.publicBaseUrl}).`);
  if (!opts.scheduler) throw new Error("Live mode needs a scheduler (Inngest) so reminders fire.");
  return {
    dryRun: false,
    search: new TavilySearch(env.TAVILY_API_KEY!),
    fetcher: new HttpFetcher(),
    email: new ResendEmail(resendClient(env.RESEND_API_KEY!)),
    notifier: new SlackNotifier(env.SLACK_WEBHOOK_URL!),
    commerce: new PolarCommerce(
      polarClient({ accessToken: env.POLAR_ACCESS_TOKEN!, server: env.POLAR_SERVER, organizationId: env.POLAR_ORGANIZATION_ID }),
      { publicBaseUrl: opts.publicBaseUrl },
    ),
    scheduler: opts.scheduler,
    emailDomain: env.EMAIL_DOMAIN!,
    publicBaseUrl: opts.publicBaseUrl,
  };
}
