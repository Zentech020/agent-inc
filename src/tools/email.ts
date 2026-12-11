import { z } from "zod";
import { listEmails, readEmail, sendEmail } from "../email/inbox";
import { defineTool } from "./types";

export const emailList = defineTool({
  name: "email_list",
  description: "List emails in your inbox (newest first), with a short preview.",
  input: z.object({
    unreadOnly: z.boolean().default(false),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  async handler(input, ctx) {
    return { emails: await listEmails(ctx.db, ctx.agentId, input) };
  },
});

export const emailRead = defineTool({
  name: "email_read",
  description: "Read one email in full. Marks it as read.",
  input: z.object({ id: z.string().uuid() }),
  handler: ({ id }, ctx) => readEmail(ctx.db, ctx.agentId, id, ctx.clock.now()),
});

export const emailSend = defineTool({
  name: "email_send",
  description:
    "Send an email from your address. Only to people who emailed you first (no cold outreach); rate limited per day. A footer saying you are an AI agent is added automatically.",
  sideEffect: true,
  input: z.object({
    to: z.string().email(),
    subject: z.string().min(1).max(200),
    text: z.string().min(1).max(10_000).describe("Plain text body"),
    inReplyToEmailId: z.string().uuid().optional().describe("Id of the email you are replying to, to keep the thread"),
  }),
  handler: (input, ctx) =>
    sendEmail(
      {
        db: ctx.db, services: ctx.services, policy: ctx.policy, agentId: ctx.agentId, displayName: ctx.config.displayName,
        runId: ctx.runId, now: ctx.clock.now(), shopUrl: ctx.shopUrl,
      },
      input,
    ),
});
