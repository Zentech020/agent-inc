import { z } from "zod";
import { archiveProduct, createProduct, updateProduct } from "../commerce/products";
import { defineTool, type ToolContext } from "./types";

const fileSchema = z
  .object({
    format: z.enum(["md", "pdf", "zip"]).describe("md = one markdown file; pdf = one markdown file rendered to PDF; zip = several markdown files"),
    filename: z.string().min(1).max(80).describe("Download file name, without extension"),
    files: z
      .array(z.object({ name: z.string().min(1).max(80), content: z.string().min(1).describe("Markdown") }))
      .min(1)
      .max(20),
  })
  .describe("The downloadable file buyers get. Total content max 200,000 characters.");

const cctx = (ctx: ToolContext) => ({ db: ctx.db, services: ctx.services, policy: ctx.policy, agentId: ctx.agentId, runId: ctx.runId });

export const productCreate = defineTool({
  name: "product_create",
  description: "Create a product in your shop with a downloadable file you write. It goes live with a checkout link immediately. Prices in USD.",
  sideEffect: true,
  input: z.object({
    name: z.string().min(2).max(100),
    description: z.string().min(10).max(5000).describe("Markdown shown on the product page and checkout"),
    priceUsd: z.number(),
    file: fileSchema,
  }),
  handler: (input, ctx) => createProduct(cctx(ctx), input),
});

export const productUpdate = defineTool({
  name: "product_update",
  description: "Update a product's name, description, price and/or file. Omitted fields are unchanged.",
  sideEffect: true,
  input: z.object({
    productId: z.string().uuid(),
    name: z.string().min(2).max(100).optional(),
    description: z.string().min(10).max(5000).optional(),
    priceUsd: z.number().optional(),
    file: fileSchema.optional(),
  }),
  handler: (input, ctx) => updateProduct(cctx(ctx), input),
});

export const productArchive = defineTool({
  name: "product_archive",
  description: "Take a product off sale. Past buyers keep access to their download.",
  sideEffect: true,
  input: z.object({ productId: z.string().uuid() }),
  handler: ({ productId }, ctx) => archiveProduct(cctx(ctx), productId),
});
