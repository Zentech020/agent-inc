import { z } from "zod";
import { requestRefund, requestSpend } from "../approvals/approvals";
import { defineTool, type ToolContext } from "./types";

const actx = (ctx: ToolContext) => ({
  db: ctx.db, services: ctx.services, policy: ctx.policy, config: ctx.config, agentId: ctx.agentId,
  runId: ctx.runId, now: ctx.clock.now(), tz: ctx.tz,
});

export const requestSpendTool = defineTool({
  name: "request_spend",
  description:
    "Ask to spend money from your weekly spending budget (e.g. a tool subscription or an ad). Small amounts within budget are approved automatically; larger ones go to the human operator. Requests over your remaining budget are refused. The operator makes the payment by hand.",
  sideEffect: true,
  input: z.object({
    amountUsd: z.number().positive(),
    vendor: z.string().min(1).max(100),
    reason: z.string().min(5).max(1000).describe("What it is for and the return you expect"),
  }),
  handler: (input, ctx) => requestSpend(actx(ctx), input),
});

export const refundTool = defineTool({
  name: "refund",
  description: "Refund all or part of an order. Small refunds happen immediately; larger ones need the operator's approval.",
  sideEffect: true,
  input: z.object({
    orderId: z.string().uuid(),
    amountUsd: z.number().positive(),
    reason: z.string().min(3).max(500),
  }),
  handler: (input, ctx) => requestRefund(actx(ctx), input),
});
