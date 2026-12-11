import { describe, expect, it } from "vitest";
import { applyCacheControl } from "../src/llm/caching";
import type { ChatMessage } from "../src/llm/types";

const msgs: ChatMessage[] = [
  { role: "system", content: "sys" },
  { role: "user", content: "hi" },
];
const marked = (m: ChatMessage) => Array.isArray(m.content) && JSON.stringify(m.content).includes("cache_control");

describe("applyCacheControl", () => {
  it("marks system and last message for Anthropic", () => {
    const out = applyCacheControl("anthropic/claude-sonnet-5.5", msgs);
    expect(out.map(marked)).toEqual([true, true]);
  });
  it("marks only the system message for Gemini", () => {
    expect(applyCacheControl("google/gemini-3-pro", msgs).map(marked)).toEqual([true, false]);
  });
  it("leaves automatic-caching providers untouched", () => {
    expect(applyCacheControl("openai/gpt-5.5", msgs)).toBe(msgs);
  });
});
