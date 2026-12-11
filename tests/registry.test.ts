import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../src/tools/registry";
import { defineTool, ToolError, type ToolContext } from "../src/tools/types";

const echo = defineTool({
  name: "echo",
  description: "Echo",
  input: z.object({ text: z.string(), times: z.number().int().default(1) }),
  async handler({ text, times }) { return { text: text.repeat(times) }; },
});
const boom = defineTool({
  name: "boom",
  description: "Throws",
  input: z.object({}),
  async handler() { throw new Error("kaboom"); },
});
const refuse = defineTool({
  name: "refuse",
  description: "Refuses",
  input: z.object({}),
  async handler() { throw new ToolError("over budget", "budget_exceeded"); },
});

const reg = new ToolRegistry([echo, boom, refuse] as never);
const ctx = {} as ToolContext;

describe("ToolRegistry", () => {
  it("converts to OpenAI function tools with JSON schema", () => {
    const [t] = reg.toOpenAI();
    expect(t).toMatchObject({ type: "function", function: { name: "echo", description: "Echo" } });
    const params = (t as { function: { parameters: Record<string, unknown> } }).function.parameters;
    expect(params.type).toBe("object");
    expect(params.required).toEqual(["text"]);
    expect(params.$schema).toBeUndefined();
  });

  it("validates and runs handlers", async () => {
    const r = await reg.execute("echo", '{"text":"ab","times":2}', ctx);
    expect(r).toMatchObject({ isError: false, output: { text: "abab" } });
  });

  it("returns errors as results instead of throwing", async () => {
    expect((await reg.execute("nope", "{}", ctx)).isError).toBe(true);
    expect((await reg.execute("echo", "{bad json", ctx)).isError).toBe(true);
    expect((await reg.execute("echo", '{"text":1}', ctx)).isError).toBe(true);
    const thrown = await reg.execute("boom", "{}", ctx);
    expect(thrown).toMatchObject({ isError: true, output: { error: "kaboom", code: "internal_error" } });
    const refused = await reg.execute("refuse", "{}", ctx);
    expect(refused.output).toEqual({ error: "over budget", code: "budget_exceeded" });
  });
});
