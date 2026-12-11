import { parsePolarWebhook } from "@/integrations/polar";
import { handlePolarEvent } from "@/integrations/polarWebhook";
import { getRuntime } from "@/runtime";

/**
 * Polar webhook: order.paid (sale), order.refunded / order.updated (refunds).
 * Subscribe to those events in Polar with this URL; secret in POLAR_WEBHOOK_SECRET.
 */
export async function POST(req: Request) {
  const secret = process.env.POLAR_WEBHOOK_SECRET;
  if (!secret) return Response.json({ error: "Polar webhooks are not configured" }, { status: 503 });
  const raw = await req.text();
  let event: Awaited<ReturnType<typeof parsePolarWebhook>>;
  try {
    event = await parsePolarWebhook(raw, req.headers, secret);
  } catch {
    return Response.json({ error: "invalid signature" }, { status: 403 });
  }
  try {
    const rt = await getRuntime();
    const r = await handlePolarEvent(rt.db, rt.publisher, event);
    return Response.json({ ok: true, ...r }, { status: 202 });
  } catch (e) {
    console.error("[polar webhook]", e);
    return Response.json({ error: "processing failed" }, { status: 500 });
  }
}
