import { HttpFetcher } from "./fetcher";
import { MockCommerce, MockEmail, MockNotifier, MockScheduler, MockSearch } from "./mocks";
import { TavilySearch } from "./tavily";
import type { Scheduler, Services } from "./types";

export type { Services } from "./types";

/**
 * Build the service container. In dry-run, everything with external side effects
 * (commerce, email, Slack) is mocked. Read-only services (search, fetch) stay real when configured.
 */
export function createServices(opts: {
  dryRun: boolean;
  publicBaseUrl: string;
  env?: NodeJS.ProcessEnv;
  /** Wakes the agent for reminders (Inngest). Default: a mock that records only. */
  scheduler?: Scheduler;
}): Services {
  const env = opts.env ?? process.env;
  if (!opts.dryRun) {
    // Real Polar / Resend / Slack / Inngest implementations arrive in milestones 3 and 5.
    throw new Error("Live mode is not available yet: real integrations arrive in milestone 5. Use dry-run.");
  }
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
