import { randomUUID } from "node:crypto";
import { z } from "zod";
import { budgetStatus, recordLedger } from "../ledger/ledger";
import { formatUsd, usdToMicros } from "../lib/money";
import { defineTool, ToolError } from "./types";

export const webSearch = defineTool({
  name: "web_search",
  description: "Search the web. Each search costs about $0.008, charged to your token budget. Returns a short answer and result snippets.",
  input: z.object({
    query: z.string().min(2).max(400),
    maxResults: z.number().int().min(1).max(10).default(5),
  }),
  async handler({ query, maxResults }, ctx) {
    const cost = usdToMicros(ctx.services.search.costPerCallUsd);
    const b = await budgetStatus(ctx.db, ctx.config, ctx.clock.now(), ctx.tz);
    if (b.token.left < cost) throw new ToolError(`Refused: token budget left (${formatUsd(Math.max(0, b.token.left))}) is below the cost of a search.`, "budget_exceeded");
    const res = await ctx.services.search.search(query, { maxResults });
    if (cost > 0) {
      await recordLedger(ctx.db, {
        agentId: ctx.agentId, type: "tool_cost", amountMicros: cost, description: `${ctx.services.search.name} search`,
        ref: `search:${randomUUID()}`, runId: ctx.runId, occurredAt: ctx.clock.now(),
      });
    }
    return res;
  },
});

export const fetchUrl = defineTool({
  name: "fetch_url",
  description: "Fetch a public web page and return its readable text (HTML is converted to text, long pages are cut).",
  input: z.object({ url: z.string().url().max(2000) }),
  async handler({ url }, ctx) {
    try {
      return await ctx.services.fetcher.fetch(url);
    } catch (err) {
      throw new ToolError(`Could not fetch ${url}: ${err instanceof Error ? err.message : String(err)}`, "fetch_failed");
    }
  },
});
