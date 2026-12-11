import { z } from "zod";
import { schema } from "../db/client";
import { getScorecard } from "../ledger/scorecard";
import { defineTool } from "./types";

export const getScorecardTool = defineTool({
  name: "get_scorecard",
  description:
    "Your current numbers from the arena ledger (the single source of truth): revenue, refunds, spend, token cost and margin for this week and all time, budgets left this week, and open reminders. All amounts in USD.",
  input: z.object({}),
  async handler(_input, ctx) {
    return getScorecard(ctx.db, ctx.config, ctx.clock.now(), ctx.tz);
  },
});

export const logNote = defineTool({
  name: "log_note",
  description: "Post a short public 'thought of the day' line to the live page. Max 280 characters.",
  input: z.object({ text: z.string().min(1).max(280) }),
  async handler({ text }, ctx) {
    await ctx.db.insert(schema.logNotes).values({ agentId: ctx.agentId, runId: ctx.runId, text });
    return { ok: true };
  },
});

export const endRun = defineTool({
  name: "end_run",
  description:
    "Finish this run. Give a summary of what you did and why. It is public and is shown to you at the start of later runs. Call it last.",
  input: z.object({ summary: z.string().min(1).max(2000) }),
  async handler({ summary }, ctx) {
    ctx.endRun(summary);
    return { ok: true, message: "Run will end after this batch of tool calls." };
  },
});
