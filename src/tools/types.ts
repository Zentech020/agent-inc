import type { z } from "zod";
import type { AgentConfig } from "../config/schema";
import type { DB } from "../db/client";
import type { Clock } from "../lib/clock";

export interface ToolContext {
  agentId: string;
  runId: string;
  config: AgentConfig;
  db: DB;
  clock: Clock;
  dryRun: boolean;
  /** IANA timezone for weeks and display. */
  tz: string;
  /** Ends the run after the current batch of tool calls. */
  endRun(summary: string): void;
}

/**
 * Provider-neutral tool definition. `input` is a zod schema: it validates arguments and
 * is converted to JSON Schema at the edge (see registry.ts).
 */
export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  handler(input: z.output<S>, ctx: ToolContext): Promise<unknown>;
}

export function defineTool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** Expected, model-facing failure (bad input, guardrail refusal). Returned to the model as a tool result. */
export class ToolError extends Error {
  constructor(message: string, readonly code = "tool_error") {
    super(message);
    this.name = "ToolError";
  }
}
