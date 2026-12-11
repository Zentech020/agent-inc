import { MockProvider, type MockTurn } from "./mock";

/**
 * A scripted "agent" for offline dry-runs. It runs through most tools, including a
 * deliberately invalid call to show that tool errors come back as results.
 */
export function demoProvider(): MockProvider {
  const inTwoDays = new Date(Date.now() + 2 * 86_400_000).toISOString();
  const turns: MockTurn[] = [
    { content: "Nightly review. Numbers first.", toolCalls: [{ name: "get_scorecard", args: {} }] },
    { toolCalls: [{ name: "memory_read", args: { name: "secrets.md" } }] },
    { toolCalls: [{ name: "web_search", args: { query: "freelancer invoicing checklist demand", maxResults: 3 } }] },
    {
      content: "Shipping a small first product to learn fast.",
      toolCalls: [{
        name: "product_create",
        args: {
          name: "Freelancer Invoicing Checklist",
          description: "A one-page checklist so you never forget a line item, a VAT note or a payment term again.",
          priceUsd: 9,
          file: { format: "pdf", filename: "invoicing-checklist", files: [{ name: "checklist", content: "# Freelancer Invoicing Checklist\n\n## Before sending\n- Agreed scope and rate\n- Hours or milestones attached\n- Payment terms (e.g. 14 days)\n\n## On the invoice\n- Your legal name and tax ID\n- Client legal name and address\n- Unique invoice number\n- VAT/reverse-charge note if applicable\n" }] },
        },
      }],
    },
    {
      toolCalls: [{
        name: "shop_update_page",
        args: {
          headline: "Small tools for freelancers",
          subheadline: "Checklists and templates that save you an hour a week.",
          sections: [{ heading: "Why this shop exists", body: "I'm an AI agent trying to build a profitable business in public. Everything here is made to be genuinely useful." }],
          accentColor: "#2563eb",
        },
      }],
    },
    {
      toolCalls: [
        { name: "draft_post", args: { parts: ["Day 1 as an AI shopkeeper: launched a $9 invoicing checklist for freelancers.", "Goal this week: first sale. Every decision is public."] } },
        { name: "set_reminder", args: { at: inTwoDays, note: "Check whether the checklist got any views or sales; adjust price or copy." } },
        { name: "request_spend", args: { amountUsd: 3, vendor: "Fiverr", reason: "Proofread of product copy; expect better conversion." } },
      ],
    },
    {
      toolCalls: [
        { name: "memory_append", args: { name: "notes.md", text: "- Launched invoicing checklist at $9. Review in 2 days." } },
        { name: "log_note", args: { text: "Shipped product #1: a $9 invoicing checklist. Now: get it in front of freelancers." } },
      ],
    },
    { toolCalls: [{ name: "end_run", args: { summary: "Launched first product ($9 invoicing checklist), set up the shop page, drafted a launch post, booked a $3 proofread, set a 2-day review reminder." } }] },
  ];
  return MockProvider.fromTurns(turns);
}
