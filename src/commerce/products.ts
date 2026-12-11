import { and, count, eq } from "drizzle-orm";
import type { ArenaPolicy } from "../config";
import { schema, type DB } from "../db/client";
import { microsToUsd, usdToMicros } from "../lib/money";
import { withSideEffect } from "../services/audit";
import type { Services } from "../services/types";
import { ToolError } from "../tools/types";
import { buildProductFile, type FileFormat, type SourceFile } from "./files";

export interface FileSpec { format: FileFormat; filename: string; files: SourceFile[] }

interface Ctx { db: DB; services: Services; policy: ArenaPolicy; agentId: string; runId?: string }

function checkPrice(priceUsd: number, policy: ArenaPolicy) {
  if (priceUsd < policy.productMinPriceUsd || priceUsd > policy.productMaxPriceUsd) {
    throw new ToolError(`Price must be between $${policy.productMinPriceUsd} and $${policy.productMaxPriceUsd}`, "invalid_price");
  }
  if (Math.round(priceUsd * 100) !== priceUsd * 100) throw new ToolError("Price must have at most 2 decimals", "invalid_price");
}

async function buildFile(spec: FileSpec) {
  try {
    return await buildProductFile(spec);
  } catch (err) {
    throw new ToolError(err instanceof Error ? err.message : String(err), "invalid_file");
  }
}

async function getOwnProduct(ctx: Ctx, productId: string) {
  const [p] = await ctx.db
    .select()
    .from(schema.products)
    .where(and(eq(schema.products.id, productId), eq(schema.products.agentId, ctx.agentId)));
  if (!p) throw new ToolError(`No product ${productId} in your shop`, "not_found");
  return p;
}

export function publicProduct(p: typeof schema.products.$inferSelect) {
  return {
    id: p.id, name: p.name, priceUsd: microsToUsd(p.priceMicros), status: p.status, checkoutUrl: p.checkoutUrl,
    updatedAt: p.updatedAt.toISOString(),
  };
}

export async function createProduct(
  ctx: Ctx,
  input: { name: string; description: string; priceUsd: number; file: FileSpec },
) {
  checkPrice(input.priceUsd, ctx.policy);
  const [{ n } = { n: 0 }] = await ctx.db
    .select({ n: count() })
    .from(schema.products)
    .where(and(eq(schema.products.agentId, ctx.agentId), eq(schema.products.status, "active")));
  if (n >= ctx.policy.maxActiveProducts) {
    throw new ToolError(`You already have ${n} active products (max ${ctx.policy.maxActiveProducts}). Archive one first.`, "limit");
  }
  const built = await buildFile(input.file);

  const [product] = await ctx.db
    .insert(schema.products)
    .values({
      agentId: ctx.agentId, name: input.name, description: input.description,
      priceMicros: usdToMicros(input.priceUsd), provider: ctx.services.commerce.name, status: "active",
    })
    .returning();
  const [file] = await ctx.db
    .insert(schema.productFiles)
    .values({
      agentId: ctx.agentId, productId: product!.id, filename: built.filename, format: built.format,
      contentType: built.contentType, sizeBytes: built.bytes.length, bytes: built.bytes, source: built.source,
    })
    .returning({ id: schema.productFiles.id });

  try {
    const res = await withSideEffect(
      ctx.db,
      {
        agentId: ctx.agentId, runId: ctx.runId, service: ctx.services.commerce.name, action: "create_product",
        dryRun: ctx.services.dryRun, payload: { productId: product!.id, name: input.name, priceUsd: input.priceUsd, file: built.filename },
      },
      () => ctx.services.commerce.createProduct({
        arenaProductId: product!.id, agentId: ctx.agentId, name: input.name, description: input.description,
        priceCents: Math.round(input.priceUsd * 100),
        file: { filename: built.filename, contentType: built.contentType, bytes: built.bytes },
      }),
    );
    const [updated] = await ctx.db
      .update(schema.products)
      .set({ fileId: file!.id, providerRef: res.ref, checkoutUrl: res.checkoutUrl, updatedAt: new Date() })
      .where(eq(schema.products.id, product!.id))
      .returning();
    return { ...publicProduct(updated!), file: { filename: built.filename, sizeBytes: built.bytes.length } };
  } catch (err) {
    // Provider failed: don't leave a half-created product listed in the shop.
    await ctx.db.update(schema.products).set({ status: "archived", updatedAt: new Date() }).where(eq(schema.products.id, product!.id));
    throw err;
  }
}

export async function updateProduct(
  ctx: Ctx,
  input: { productId: string; name?: string; description?: string; priceUsd?: number; file?: FileSpec },
) {
  const p = await getOwnProduct(ctx, input.productId);
  if (p.status !== "active") throw new ToolError("Archived products can't be updated", "archived");
  if (input.priceUsd !== undefined) checkPrice(input.priceUsd, ctx.policy);
  if (input.name === undefined && input.description === undefined && input.priceUsd === undefined && !input.file) {
    throw new ToolError("Nothing to update", "empty_update");
  }
  const built = input.file ? await buildFile(input.file) : undefined;

  const res = await withSideEffect(
    ctx.db,
    {
      agentId: ctx.agentId, runId: ctx.runId, service: ctx.services.commerce.name, action: "update_product",
      dryRun: ctx.services.dryRun,
      payload: { productId: p.id, name: input.name, priceUsd: input.priceUsd, file: built?.filename, descriptionChanged: input.description !== undefined },
    },
    () => ctx.services.commerce.updateProduct(p.providerRef, {
      name: input.name, description: input.description,
      priceCents: input.priceUsd !== undefined ? Math.round(input.priceUsd * 100) : undefined,
      file: built && { filename: built.filename, contentType: built.contentType, bytes: built.bytes },
    }),
  );

  let fileId = p.fileId;
  if (built) {
    const [file] = await ctx.db
      .insert(schema.productFiles)
      .values({
        agentId: ctx.agentId, productId: p.id, filename: built.filename, format: built.format,
        contentType: built.contentType, sizeBytes: built.bytes.length, bytes: built.bytes, source: built.source,
      })
      .returning({ id: schema.productFiles.id });
    fileId = file!.id;
  }
  const [updated] = await ctx.db
    .update(schema.products)
    .set({
      ...(input.name !== undefined && { name: input.name }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.priceUsd !== undefined && { priceMicros: usdToMicros(input.priceUsd) }),
      fileId,
      providerRef: res.ref,
      ...(res.checkoutUrl && { checkoutUrl: res.checkoutUrl }),
      updatedAt: new Date(),
    })
    .where(eq(schema.products.id, p.id))
    .returning();
  return publicProduct(updated!);
}

export async function archiveProduct(ctx: Ctx, productId: string) {
  const p = await getOwnProduct(ctx, productId);
  if (p.status === "archived") return { ...publicProduct(p), note: "Already archived" };
  await withSideEffect(
    ctx.db,
    { agentId: ctx.agentId, runId: ctx.runId, service: ctx.services.commerce.name, action: "archive_product", dryRun: ctx.services.dryRun, payload: { productId: p.id } },
    () => ctx.services.commerce.archiveProduct(p.providerRef),
  );
  const [updated] = await ctx.db
    .update(schema.products)
    .set({ status: "archived", updatedAt: new Date() })
    .where(eq(schema.products.id, p.id))
    .returning();
  return publicProduct(updated!);
}
