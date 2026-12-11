import OpenAI from "openai";
import { applyCacheControl } from "./caching";
import type { CompletionRequest, CompletionResponse, ModelProvider } from "./types";

const BASE_URL = "https://openrouter.ai/api/v1";

interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export class OpenRouterProvider implements ModelProvider {
  readonly name = "openrouter";
  private client: OpenAI;

  constructor(private apiKey: string, opts: { appUrl?: string; appName?: string; maxRetries?: number } = {}) {
    this.client = new OpenAI({
      apiKey,
      baseURL: BASE_URL,
      maxRetries: opts.maxRetries ?? 3,
      timeout: 180_000,
      defaultHeaders: {
        ...(opts.appUrl ? { "HTTP-Referer": opts.appUrl } : {}),
        "X-Title": opts.appName ?? "agent-arena",
      },
    });
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const started = Date.now();
    const body = {
      model: req.model,
      messages: applyCacheControl(req.model, req.messages),
      tools: req.tools.length ? req.tools : undefined,
      tool_choice: req.tools.length ? "auto" : undefined,
      max_tokens: req.maxOutputTokens,
      usage: { include: true }, // OpenRouter: return cost in the usage block
    };
    const res = await this.client.chat.completions.create(
      body as unknown as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
      { signal: req.signal },
    );
    const latencyMs = Date.now() - started;
    const choice = res.choices[0];
    if (!choice) throw new Error(`OpenRouter returned no choices (id ${res.id})`);
    const usage = (res.usage ?? {}) as OpenRouterUsage;
    let costUsd = usage.cost;
    if (costUsd === undefined) costUsd = await this.lookupCost(res.id);

    const msg = choice.message;
    return {
      message: {
        role: "assistant",
        content: msg.content ?? null,
        ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
      },
      usage: {
        promptTokens: usage.prompt_tokens ?? 0,
        completionTokens: usage.completion_tokens ?? 0,
        cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
        costUsd,
      },
      finishReason: choice.finish_reason ?? null,
      servedModel: res.model,
      generationId: res.id,
      latencyMs,
    };
  }

  /** Fallback when usage.cost is missing: ask the generation endpoint. Throws if still unknown, so spend is never silently zero. */
  private async lookupCost(id: string): Promise<number> {
    for (const delay of [500, 1500, 4000]) {
      await new Promise((r) => setTimeout(r, delay));
      const r = await fetch(`${BASE_URL}/generation?id=${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (r.ok) {
        const j = (await r.json()) as { data?: { total_cost?: number } };
        if (typeof j.data?.total_cost === "number") return j.data.total_cost;
      }
    }
    throw new Error(`Could not determine cost for generation ${id}`);
  }
}
