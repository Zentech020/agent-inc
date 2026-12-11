import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";

export type ChatMessage = ChatCompletionMessageParam;
export type AssistantMessage = ChatCompletionAssistantMessageParam;
export type OpenAITool = ChatCompletionTool;

export interface CompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools: OpenAITool[];
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export interface CompletionUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** USD, as reported by the provider. */
  costUsd: number;
}

export interface CompletionResponse {
  message: AssistantMessage;
  usage: CompletionUsage;
  finishReason: string | null;
  servedModel?: string;
  generationId?: string;
  latencyMs: number;
}

/** Any chat model backend. OpenRouter in production, a scripted mock in tests / offline dry-runs. */
export interface ModelProvider {
  readonly name: string;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}
