import type { ChatMessage } from "./types";

/**
 * Add explicit prompt-cache breakpoints for providers that need them (Anthropic, Gemini via OpenRouter).
 * OpenAI / DeepSeek / Grok etc. cache automatically on a stable prefix, so they get no markers.
 * Breakpoints: end of the system message (stable across runs) and, for Anthropic, the last message
 * (so earlier steps of the same run are read from cache).
 */
export function applyCacheControl(model: string, messages: ChatMessage[]): ChatMessage[] {
  const anthropic = model.startsWith("anthropic/");
  const gemini = model.startsWith("google/gemini");
  if (!anthropic && !gemini) return messages;

  const mark = (m: ChatMessage): ChatMessage => {
    if (typeof m.content !== "string" || m.content.length === 0) return m;
    if (m.role !== "system" && m.role !== "user" && m.role !== "tool") return m;
    // `cache_control` is an OpenRouter extension, not in the OpenAI types.
    const part = { type: "text", text: m.content, cache_control: { type: "ephemeral" } };
    return { ...m, content: [part] } as unknown as ChatMessage;
  };

  const out = messages.slice();
  const sysIdx = out.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) out[sysIdx] = mark(out[sysIdx]!);
  if (anthropic && out.length - 1 !== sysIdx) out[out.length - 1] = mark(out[out.length - 1]!);
  return out;
}
