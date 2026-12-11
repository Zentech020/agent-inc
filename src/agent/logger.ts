import type { AssistantMessage } from "../llm/types";

/** Live run events (the DB is the durable log; this is for consoles and streaming). */
export interface RunLogger {
  runStart(e: { runId: string; agentId: string; model: string; trigger: string; dryRun: boolean }): void;
  modelCall(e: { step: number; promptTokens: number; completionTokens: number; cachedTokens: number; costUsd: number; latencyMs: number }): void;
  assistant(e: { step: number; message: AssistantMessage }): void;
  toolCall(e: { step: number; name: string; input: unknown; output: unknown; isError: boolean; durationMs: number }): void;
  runEnd(e: { runId: string; status: string; stopReason: string | null; summary: string | null; steps: number; costUsd: number }): void;
}

export const silentLogger: RunLogger = {
  runStart() {}, modelCall() {}, assistant() {}, toolCall() {}, runEnd() {},
};
