import type { z } from "zod";
import type { ArenaPolicy } from "../config";
import type { AgentConfig } from "../config/schema";
import type { DB } from "../db/client";
import type { Clock } from "../lib/clock";
import type { Services } from "../services/types";

export interface ToolContext {
  agentId: string;
  runId: string;
  config: AgentConfig;
  db: DB;
  clock: Clock;
  dryRun: boolean;
  /** IANA timezone for weeks and display. */
  tz: string;
  services: Services;
  /** Public URL of this agent's shop. */
  shopUrl: string;
  policy: ArenaPolicy;
  /** True if a kill switch was flipped since the run started. */
  isKilled(): Promise<boolean>;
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
  /** Has external side effects: refused if a kill switch is on. */
  sideEffect?: boolean;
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
