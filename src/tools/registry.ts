import { z } from "zod";
import type { OpenAITool } from "../llm/types";
import { ToolError, type ToolContext, type ToolDef } from "./types";

export interface ToolExecution {
  output: unknown;
  isError: boolean;
  durationMs: number;
  parsedInput: unknown;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>();

  constructor(defs: ToolDef[]) {
    for (const d of defs) {
      if (this.tools.has(d.name)) throw new Error(`Duplicate tool ${d.name}`);
      this.tools.set(d.name, d);
    }
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Convert neutral definitions to the OpenAI function-tool format. */
  toOpenAI(): OpenAITool[] {
    return [...this.tools.values()].map((t) => {
      const { $schema: _ignored, ...parameters } = z.toJSONSchema(t.input, { io: "input" }) as Record<string, unknown>;
      return { type: "function", function: { name: t.name, description: t.description, parameters } };
    });
  }

  /** Never throws: every failure becomes an error result for the model. */
  async execute(name: string, rawArgs: string, ctx: ToolContext): Promise<ToolExecution> {
    const started = Date.now();
    const done = (output: unknown, isError: boolean, parsedInput: unknown): ToolExecution => ({
      output, isError, parsedInput, durationMs: Date.now() - started,
    });

    let args: unknown;
    try {
      args = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch {
      return done({ error: `Arguments are not valid JSON: ${rawArgs.slice(0, 200)}`, code: "invalid_json" }, true, rawArgs);
    }
    const tool = this.tools.get(name);
    if (!tool) return done({ error: `Unknown tool "${name}". Available: ${this.names().join(", ")}`, code: "unknown_tool" }, true, args);

    const parsed = tool.input.safeParse(args);
    if (!parsed.success) {
      return done({ error: `Invalid arguments: ${z.prettifyError(parsed.error)}`, code: "invalid_arguments" }, true, args);
    }
    try {
      if (tool.sideEffect && (await ctx.isKilled())) {
        throw new ToolError("A kill switch is on. Actions with external effects are disabled.", "killed");
      }
      const output = await tool.handler(parsed.data, ctx);
      return done(output ?? { ok: true }, false, parsed.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof ToolError ? err.code : "internal_error";
      return done({ error: message, code }, true, parsed.data);
    }
  }
}
