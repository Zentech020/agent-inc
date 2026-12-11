import { z } from "zod";
import { MEMORY_FILE_MAX_CHARS, MEMORY_FILES, readMemory, writeMemory } from "../agent/state";
import { defineTool, ToolError } from "./types";

const fileName = z.enum(MEMORY_FILES).describe("Which memory file");

export const memoryRead = defineTool({
  name: "memory_read",
  description:
    "Read one of your memory files (markdown). POLICY.md = your operating policy, rules-learned.md = lessons you have learned, notes.md = scratch notes. POLICY.md and rules-learned.md are also shown at the top of every run as of the run's start.",
  input: z.object({ name: fileName }),
  async handler({ name }, ctx) {
    const content = await readMemory(ctx.db, ctx.agentId, name);
    return { name, chars: content.length, content };
  },
});

export const memoryWrite = defineTool({
  name: "memory_write",
  description: `Replace the full content of a memory file. Max ${MEMORY_FILE_MAX_CHARS} characters. Changes to POLICY.md and rules-learned.md take effect in your context from the next run. Memory is public.`,
  input: z.object({ name: fileName, content: z.string() }),
  async handler({ name, content }, ctx) {
    if (content.length > MEMORY_FILE_MAX_CHARS) {
      throw new ToolError(`Content is ${content.length} chars; the limit is ${MEMORY_FILE_MAX_CHARS}. Condense it.`, "too_large");
    }
    await writeMemory(ctx.db, ctx.agentId, name, content, ctx.runId);
    return { ok: true, name, chars: content.length };
  },
});

export const memoryAppend = defineTool({
  name: "memory_append",
  description: `Append text to the end of a memory file (a newline is added before it). The file may not exceed ${MEMORY_FILE_MAX_CHARS} characters.`,
  input: z.object({ name: fileName, text: z.string().min(1) }),
  async handler({ name, text }, ctx) {
    const current = await readMemory(ctx.db, ctx.agentId, name);
    const next = current.length === 0 ? text : `${current.replace(/\n*$/, "")}\n${text}`;
    if (next.length > MEMORY_FILE_MAX_CHARS) {
      throw new ToolError(
        `File would be ${next.length} chars; the limit is ${MEMORY_FILE_MAX_CHARS}. Use memory_write to condense it first.`,
        "too_large",
      );
    }
    await writeMemory(ctx.db, ctx.agentId, name, next, ctx.runId);
    return { ok: true, name, chars: next.length };
  },
});
