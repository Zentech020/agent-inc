/**
 * Every external service sits behind one of these interfaces so it can be swapped or mocked.
 * Real implementations: Polar (commerce), Resend (email), Slack (notifier), Tavily (search),
 * Inngest (scheduler). Mocks are used in dry-run and tests.
 */

export interface SearchResult { title: string; url: string; snippet: string }

export interface SearchProvider {
  readonly name: string;
  /** Cost per call in USD, charged to the agent's token (compute) budget. */
  readonly costPerCallUsd: number;
  search(query: string, opts: { maxResults: number }): Promise<{ answer?: string; results: SearchResult[] }>;
}

export interface FetchedPage { url: string; status: number; contentType: string; title?: string; text: string }

export interface Fetcher {
  fetch(url: string): Promise<FetchedPage>;
}

export interface OutboundEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
}

export interface EmailProvider {
  readonly name: string;
  send(msg: OutboundEmail): Promise<{ providerId: string; messageId?: string }>;
}

export interface Notifier {
  readonly name: string;
  notify(msg: { text: string; url?: string }): Promise<void>;
}

export interface ProductFilePayload { filename: string; contentType: string; bytes: Uint8Array }

export interface CommerceProductInput {
  arenaProductId: string;
  agentId: string;
  name: string;
  description: string;
  priceCents: number;
  file: ProductFilePayload;
}

/** Opaque provider ids stored on the product row (e.g. Polar product, benefit, file, checkout link ids). */
export type ProviderRef = Record<string, string>;

export interface CommerceProvider {
  readonly name: string;
  createProduct(input: CommerceProductInput): Promise<{ ref: ProviderRef; checkoutUrl: string }>;
  updateProduct(
    ref: ProviderRef,
    patch: { name?: string; description?: string; priceCents?: number; file?: ProductFilePayload },
  ): Promise<{ ref: ProviderRef; checkoutUrl?: string }>;
  archiveProduct(ref: ProviderRef): Promise<void>;
  refund(input: { providerOrderId: string; amountCents: number; reason: string }): Promise<{ refundId: string }>;
}

export interface Scheduler {
  readonly name: string;
  /** Schedule a wake-up for a reminder at `dueAt`. */
  scheduleReminder(r: { reminderId: string; agentId: string; dueAt: Date }): Promise<void>;
}

export interface Services {
  dryRun: boolean;
  search: SearchProvider;
  fetcher: Fetcher;
  email: EmailProvider;
  notifier: Notifier;
  commerce: CommerceProvider;
  scheduler: Scheduler;
  /** Domain the agents' inboxes live on: <agentId>@<emailDomain>. */
  emailDomain: string;
  publicBaseUrl: string;
}
