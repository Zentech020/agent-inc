import { estimateTokens } from "../lib/tokens";
import type { ChatMessage, CompletionRequest, CompletionResponse, ModelProvider } from "./types";

export interface MockTurn {
  content?: string;
  toolCalls?: { name: string; args: unknown }[];
}

/** `call` = assistant turns since the last user message, so scripts work across processes (Inngest steps). */
export type MockScript = (ctx: { call: number; messages: ChatMessage[] }) => MockTurn;

function turnIndex(messages: ChatMessage[]): number {
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const r = messages[i]!.role;
    if (r === "user") break;
    if (r === "assistant") n++;
  }
  return n;
}

/**
 * Deterministic model for tests and offline dry-runs. Usage is estimated from message size,
 * cost from a flat per-million-token price so budget logic can be exercised.
 */
export class MockProvider implements ModelProvider {
  readonly name = "mock";
  readonly requests: CompletionRequest[] = [];

  constructor(
    private script: MockScript,
    private pricing = { inputPerMTok: 3, outputPerMTok: 15 },
  ) {}

  static fromTurns(turns: MockTurn[]): MockProvider {
    return new MockProvider(({ call }) => turns[call] ?? { content: "Done." });
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push({ ...req, messages: req.messages.slice() });
    const n = turnIndex(req.messages);
    const turn = this.script({ call: n, messages: req.messages });
    const promptTokens = estimateTokens(req.messages) + estimateTokens(req.tools);
    const toolCalls = (turn.toolCalls ?? []).map((tc, i) => ({
      id: `call_${n}_${i}`,
      type: "function" as const,
      function: { name: tc.name, arguments: typeof tc.args === "string" ? tc.args : JSON.stringify(tc.args) },
    }));
    const completionTokens = estimateTokens(turn.content ?? "") + estimateTokens(toolCalls);
    return {
      message: {
        role: "assistant",
        content: turn.content ?? null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      usage: {
        promptTokens,
        completionTokens,
        cachedTokens: 0,
        costUsd: (promptTokens * this.pricing.inputPerMTok + completionTokens * this.pricing.outputPerMTok) / 1e6,
      },
      finishReason: toolCalls.length ? "tool_calls" : "stop",
      servedModel: `mock/${req.model}`,
      generationId: `mock-${n}`,
      latencyMs: 1,
    };
  }
}
