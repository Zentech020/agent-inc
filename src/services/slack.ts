import type { Notifier } from "./types";

/** Slack incoming webhook (https://api.slack.com/messaging/webhooks). */
export class SlackNotifier implements Notifier {
  readonly name = "slack";
  constructor(private webhookUrl: string) {
    if (!/^https:\/\/hooks\.slack\.com\//.test(webhookUrl)) throw new Error("SLACK_WEBHOOK_URL must be a https://hooks.slack.com/ URL");
  }

  async notify(msg: { text: string; url?: string }): Promise<void> {
    // Slack mrkdwn: escape &, <, > in our text; links use <url|label>.
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const text = msg.url ? `${esc(msg.text)}\n<${msg.url}|Open in admin>` : esc(msg.text);
    const res = await fetch(this.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Slack webhook failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
}
