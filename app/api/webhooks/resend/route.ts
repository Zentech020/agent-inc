import { handleInboundEmail } from "@/events/handlers";
import { parseResendWebhook, resendClient } from "@/integrations/resend";
import { getRuntime } from "@/runtime";

/**
 * Resend inbound email webhook (event `email.received`). Verifies the signature, stores the email
 * for the agent it was sent to (idempotent per Resend email id) and wakes that agent.
 * Non-2xx makes Resend retry, so only processing failures return 500.
 */
export async function POST(req: Request) {
  const env = process.env;
  if (!env.RESEND_API_KEY || !env.RESEND_WEBHOOK_SECRET || !env.EMAIL_DOMAIN) {
    return Response.json({ error: "Resend inbound is not configured" }, { status: 503 });
  }
  const raw = await req.text();
  const client = resendClient(env.RESEND_API_KEY);
  let parsed: Awaited<ReturnType<typeof parseResendWebhook>>;
  try {
    parsed = await parseResendWebhook(client, raw, req.headers, { webhookSecret: env.RESEND_WEBHOOK_SECRET, emailDomain: env.EMAIL_DOMAIN });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/could not fetch email/.test(msg)) {
      console.error("[resend webhook]", msg);
      return Response.json({ error: "fetch failed" }, { status: 500 });
    }
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }
  if (parsed.status === "ignored") return Response.json({ ok: true, ignored: parsed.reason });
  try {
    const rt = await getRuntime();
    const row = await handleInboundEmail(rt.db, rt.publisher, parsed.email);
    return Response.json({ ok: true, emailId: row.id, duplicate: !row.isNew });
  } catch (e) {
    console.error("[resend webhook]", e);
    return Response.json({ error: "processing failed" }, { status: 500 });
  }
}
