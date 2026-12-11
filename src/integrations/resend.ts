import { Resend } from "resend";
import { agentConfigs } from "../config";
import { normalizeAddress } from "../email/inbox";
import { htmlToText } from "../services/fetcher";
import type { EmailProvider, OutboundEmail } from "../services/types";

/**
 * Resend: outbound email, and inbound email via the `email.received` webhook.
 * Agents' addresses are <agentId>@EMAIL_DOMAIN; the domain must be set up for sending and
 * receiving in Resend (see README).
 */

export class ResendEmail implements EmailProvider {
  readonly name = "resend";
  constructor(private client: Pick<Resend, "emails">) {}

  async send(msg: OutboundEmail): Promise<{ providerId: string; messageId?: string }> {
    const headers = msg.inReplyTo ? { "In-Reply-To": msg.inReplyTo, References: msg.inReplyTo } : undefined;
    const subject = msg.inReplyTo && !/^re:/i.test(msg.subject) ? `Re: ${msg.subject}` : msg.subject;
    const res = await this.client.emails.send({ from: msg.from, to: msg.to, subject, text: msg.text, headers });
    if (res.error || !res.data) throw new Error(`Resend send failed: ${res.error?.name ?? "unknown"}: ${res.error?.message ?? "no data"}`);
    return { providerId: res.data.id };
  }
}

export interface InboundEmail {
  agentId: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  messageId?: string;
  inReplyTo?: string;
  receivedAt: Date;
  providerId: string;
}

/** Which agent an email is for: the first recipient <agentId>@<emailDomain> of a known agent. */
export function routeRecipient(recipients: string[], emailDomain: string, agentIds = agentConfigs.map((a) => a.id)): { agentId: string; address: string } | null {
  const domain = emailDomain.toLowerCase();
  for (const raw of recipients) {
    const address = normalizeAddress(raw);
    const at = address.lastIndexOf("@");
    if (at < 0 || address.slice(at + 1) !== domain) continue;
    const local = address.slice(0, at).split("+")[0]!;
    if (agentIds.includes(local)) return { agentId: local, address };
  }
  return null;
}

const header = (headers: Record<string, string> | null | undefined, name: string) =>
  Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];

/** Strip the quoted history below a reply ("On … wrote:" / "> …") to save the agent's tokens. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const cut = lines.findIndex((l, i) => /^On .+wrote:\s*$/.test(l.trim()) || (l.startsWith(">") && lines.slice(i).every((x) => x.startsWith(">") || !x.trim())));
  const kept = (cut > 0 ? lines.slice(0, cut) : lines).join("\n").trim();
  return kept || text.trim();
}

export type InboundResult =
  | { status: "ignored"; reason: string }
  | { status: "ok"; email: InboundEmail };

/**
 * Verify a Resend webhook and, for `email.received` to one of the agents, fetch the full email.
 * Throws on a bad signature (the route answers 401).
 */
export async function parseResendWebhook(
  client: Pick<Resend, "webhooks" | "emails">,
  raw: string,
  headers: Headers,
  opts: { webhookSecret: string; emailDomain: string },
): Promise<InboundResult> {
  const event = client.webhooks.verify({
    payload: raw,
    headers: {
      id: headers.get("svix-id") ?? headers.get("webhook-id") ?? "",
      timestamp: headers.get("svix-timestamp") ?? headers.get("webhook-timestamp") ?? "",
      signature: headers.get("svix-signature") ?? headers.get("webhook-signature") ?? "",
    },
    webhookSecret: opts.webhookSecret,
  });
  if (event.type !== "email.received") return { status: "ignored", reason: `event ${event.type}` };
  const d = event.data;
  const route = routeRecipient([...d.to, ...(d.received_for ?? [])], opts.emailDomain);
  if (!route) return { status: "ignored", reason: "not addressed to an agent" };

  const full = await client.emails.receiving.get(d.email_id);
  if (full.error || !full.data) throw new Error(`Resend: could not fetch email ${d.email_id}: ${full.error?.message ?? "no data"}`);
  const e = full.data;
  const body = e.text?.trim() ? e.text : e.html ? htmlToText(e.html).text : "";
  const attachments = e.attachments?.length ? `\n\n[${e.attachments.length} attachment(s) not shown]` : "";
  return {
    status: "ok",
    email: {
      agentId: route.agentId,
      from: e.from,
      to: route.address,
      subject: e.subject || "(no subject)",
      text: stripQuoted(body) + attachments,
      messageId: e.message_id || d.message_id || undefined,
      inReplyTo: header(e.headers, "in-reply-to"),
      receivedAt: new Date(e.created_at || d.created_at),
      providerId: d.email_id,
    },
  };
}

export function resendClient(apiKey: string): Resend {
  return new Resend(apiKey);
}
