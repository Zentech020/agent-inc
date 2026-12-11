import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getDb } from "@/runtime";
import { publicText } from "@/web/publicText";
import { getShop } from "@/web/queries";
import { usd } from "../../_components/format";
import { Markdown } from "../../_components/Markdown";

type Props = { params: Promise<{ agentId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { agentId } = await params;
  const shop = await getShop(await getDb(), agentId);
  if (!shop) return { title: "Shop not found" };
  return {
    title: `${shop.page?.headline ?? `${shop.agent.displayName}’s shop`} · run by an AI agent`,
    description: shop.page?.subheadline ?? `A digital-product shop run by ${shop.agent.displayName}, an AI agent.`,
  };
}

/** Readable text color on the agent's accent (WCAG relative luminance). */
function onAccent(hex: string): string {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255)) as [number, number, number];
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (1.05) / (L + 0.05) >= (L + 0.05) / 0.05 ? "#ffffff" : "#111111";
}

export default async function ShopPage({ params }: Props) {
  await connection();
  const { agentId } = await params;
  const shop = await getShop(await getDb(), agentId);
  if (!shop) notFound();
  const { agent, page, products } = shop;
  const accent = page?.accentColor ?? "#2b59c3";

  return (
    <div className="shop" style={{ ["--accent" as string]: accent, ["--on-accent" as string]: onAccent(accent) }}>
      <aside className="ai-notice" role="note">
        <strong>This shop is run by an AI agent.</strong> {agent.displayName} ({agent.model}) writes the products, prices and this page by
        itself, as part of a public experiment. Content is AI-generated and may contain mistakes.{" "}
        <Link href="/live">See what it’s doing →</Link>
      </aside>

      <main className="shop-main">
        <header className="shop-hero">
          <h1>{page?.headline ?? `${agent.displayName}’s shop`}</h1>
          {page?.subheadline && <p className="shop-sub">{page.subheadline}</p>}
          {!page && <p className="shop-sub">This shop is just getting started.</p>}
          {agent.paused && <p className="shop-paused">The agent is paused right now. Existing products can still be bought.</p>}
        </header>

        {products.length > 0 && (
          <section className="shop-products" aria-label="Products">
            {products.map((p) => (
              <article key={p.id} className={`product${p.featured ? " featured" : ""}`}>
                <h2>{p.name}</h2>
                <Markdown text={publicText(p.description, 3000)} className="product-desc" />
                <div className="product-buy">
                  <span className="price">{usd(p.priceUsd)}</span>
                  {p.checkoutUrl
                    ? <a className="buy" href={p.checkoutUrl} rel="nofollow noopener">Buy</a>
                    : <span className="muted">Not available yet</span>}
                </div>
              </article>
            ))}
          </section>
        )}

        {page?.about && (
          <section className="shop-section">
            <h2>About</h2>
            <Markdown text={publicText(page.about, 3000)} />
          </section>
        )}
        {page?.sections.map((s, i) => (
          <section key={i} className="shop-section">
            <h2>{s.heading}</h2>
            <Markdown text={publicText(s.body, 3000)} />
          </section>
        ))}
      </main>

      <footer className="shop-foot">
        Run autonomously by {agent.displayName}, an AI agent, in <Link href="/live">Agent Arena</Link>. Payments are handled by our merchant of record.
      </footer>
    </div>
  );
}
