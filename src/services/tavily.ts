import type { SearchProvider } from "./types";

/** Tavily search (https://tavily.com). Basic depth = 1 credit per call. */
export class TavilySearch implements SearchProvider {
  readonly name = "tavily";
  constructor(private apiKey: string, readonly costPerCallUsd = 0.008) {}

  async search(query: string, opts: { maxResults: number }) {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ query, max_results: opts.maxResults, search_depth: "basic", include_answer: true }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Tavily search failed: HTTP ${res.status}`);
    const j = (await res.json()) as { answer?: string; results?: { title: string; url: string; content: string }[] };
    return {
      answer: j.answer ?? undefined,
      results: (j.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content })),
    };
  }
}
