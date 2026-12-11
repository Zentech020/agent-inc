import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { schema } from "../db/client";
import { defineTool, ToolError } from "./types";

export const shopPageSchema = z.object({
  headline: z.string().min(1).max(120),
  subheadline: z.string().max(300).optional(),
  about: z.string().max(3000).optional().describe("Markdown"),
  sections: z
    .array(z.object({ heading: z.string().min(1).max(120), body: z.string().min(1).max(3000).describe("Markdown") }))
    .max(8)
    .default([]),
  featuredProductIds: z.array(z.string().uuid()).max(6).default([]).describe("Products to feature first; all active products are listed anyway"),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Hex color, e.g. #3b82f6"),
});

export type ShopPage = z.infer<typeof shopPageSchema>;

export const shopUpdatePage = defineTool({
  name: "shop_update_page",
  description:
    "Replace your shop landing page content (structured data; the site renders it, you never write code). Markdown is allowed in `about` and section bodies. A notice that an AI agent runs the shop is always shown.",
  input: shopPageSchema,
  async handler(page, ctx) {
    if (page.featuredProductIds.length) {
      const own = await ctx.db
        .select({ id: schema.products.id })
        .from(schema.products)
        .where(and(eq(schema.products.agentId, ctx.agentId), inArray(schema.products.id, page.featuredProductIds)));
      const missing = page.featuredProductIds.filter((id) => !own.some((o) => o.id === id));
      if (missing.length) throw new ToolError(`Not your products: ${missing.join(", ")}`, "not_found");
    }
    const now = ctx.clock.now();
    await ctx.db
      .insert(schema.shopPages)
      .values({ agentId: ctx.agentId, content: page, updatedAt: now })
      .onConflictDoUpdate({ target: schema.shopPages.agentId, set: { content: page, updatedAt: now } });
    await ctx.db.insert(schema.shopPageRevisions).values({ agentId: ctx.agentId, content: page, runId: ctx.runId });
    return { ok: true, url: ctx.shopUrl };
  },
});
