import { randomUUID } from "node:crypto";
import type {
  CommerceProvider, EmailProvider, Fetcher, Notifier, Scheduler, SearchProvider,
} from "./types";

/** Mocks record what they were asked to do, so tests (and dry-run logs) can inspect it. */

export class MockSearch implements SearchProvider {
  readonly name = "mock-search";
  readonly costPerCallUsd = 0.008;
  readonly queries: string[] = [];
  async search(query: string, opts: { maxResults: number }) {
    this.queries.push(query);
    return {
      answer: `(mock) No live search in dry-run without TAVILY_API_KEY. Query was: ${query}`,
      results: Array.from({ length: Math.min(opts.maxResults, 2) }, (_, i) => ({
        title: `Mock result ${i + 1} for "${query}"`,
        url: `https://example.com/mock/${i + 1}`,
        snippet: "Mock search result. Set TAVILY_API_KEY for real results.",
      })),
    };
  }
}

export class MockFetcher implements Fetcher {
  async fetch(url: string) {
    return { url, status: 200, contentType: "text/plain", title: "Mock page", text: `(mock) Contents of ${url}` };
  }
}

export class MockEmail implements EmailProvider {
  readonly name = "mock-email";
  readonly sent: Parameters<EmailProvider["send"]>[0][] = [];
  async send(msg: Parameters<EmailProvider["send"]>[0]) {
    this.sent.push(msg);
    return { providerId: `mock-email-${randomUUID()}`, messageId: `<${randomUUID()}@mock>` };
  }
}

export class MockNotifier implements Notifier {
  readonly name = "mock-notifier";
  readonly messages: { text: string; url?: string }[] = [];
  async notify(msg: { text: string; url?: string }) {
    this.messages.push(msg);
  }
}

export class MockCommerce implements CommerceProvider {
  readonly name = "mock-commerce";
  readonly calls: { op: string; args: unknown }[] = [];
  constructor(private baseUrl = "http://localhost:3000") {}

  async createProduct(input: Parameters<CommerceProvider["createProduct"]>[0]) {
    this.calls.push({ op: "createProduct", args: { ...input, file: { ...input.file, bytes: input.file.bytes.length } } });
    const id = `mock_prod_${input.arenaProductId.slice(0, 8)}`;
    return { ref: { productId: id }, checkoutUrl: `${this.baseUrl}/mock-checkout/${input.arenaProductId}` };
  }
  async updateProduct(ref: Record<string, string>, patch: Parameters<CommerceProvider["updateProduct"]>[1]) {
    this.calls.push({ op: "updateProduct", args: { ref, patch: { ...patch, file: patch.file ? patch.file.filename : undefined } } });
    return { ref };
  }
  async archiveProduct(ref: Record<string, string>) {
    this.calls.push({ op: "archiveProduct", args: ref });
  }
  async refund(input: Parameters<CommerceProvider["refund"]>[0]) {
    this.calls.push({ op: "refund", args: input });
    return { refundId: `mock_refund_${randomUUID().slice(0, 8)}` };
  }
}

export class MockScheduler implements Scheduler {
  readonly name = "mock-scheduler";
  readonly scheduled: { reminderId: string; agentId: string; dueAt: Date }[] = [];
  async scheduleReminder(r: { reminderId: string; agentId: string; dueAt: Date }) {
    this.scheduled.push(r);
  }
}
