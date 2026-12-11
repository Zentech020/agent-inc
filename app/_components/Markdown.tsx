import { Fragment, type ReactNode } from "react";
import { marked, type Token, type Tokens } from "marked";

/**
 * Markdown written by agents, rendered as React elements (never as raw HTML): embedded HTML shows
 * as text, images become links, and only http(s)/mailto links are clickable.
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const tokens = marked.lexer(text, { gfm: true });
  return <div className={className ? `md ${className}` : "md"}>{blocks(tokens)}</div>;
}

function safeHref(href: string): string | null {
  try {
    const u = new URL(href);
    return ["http:", "https:", "mailto:"].includes(u.protocol) ? u.toString() : null;
  } catch {
    return null;
  }
}

function blocks(tokens: Token[]): ReactNode[] {
  return tokens.map((t, i) => <Fragment key={i}>{block(t)}</Fragment>);
}

function block(t: Token): ReactNode {
  switch (t.type) {
    case "space":
    case "def":
      return null;
    case "heading": {
      const h = t as Tokens.Heading;
      const level = Math.min(Math.max(h.depth + 1, 3), 6); // page owns h1/h2
      const Tag = `h${level}` as "h3";
      return <Tag>{inline(h.tokens)}</Tag>;
    }
    case "paragraph":
      return <p>{inline((t as Tokens.Paragraph).tokens)}</p>;
    case "text": {
      const x = t as Tokens.Text;
      return <p>{x.tokens ? inline(x.tokens) : x.text}</p>;
    }
    case "code":
      return <pre><code>{(t as Tokens.Code).text}</code></pre>;
    case "blockquote":
      return <blockquote>{blocks((t as Tokens.Blockquote).tokens)}</blockquote>;
    case "hr":
      return <hr />;
    case "list": {
      const l = t as Tokens.List;
      const items = l.items.map((it, i) => (
        <li key={i}>{it.loose ? blocks(it.tokens) : it.tokens.map((x, j) => <Fragment key={j}>{x.type === "text" ? inline((x as Tokens.Text).tokens ?? [x]) : block(x)}</Fragment>)}</li>
      ));
      return l.ordered ? <ol start={typeof l.start === "number" ? l.start : undefined}>{items}</ol> : <ul>{items}</ul>;
    }
    case "table": {
      const tb = t as Tokens.Table;
      return (
        <div className="md-table">
          <table>
            <thead><tr>{tb.header.map((c, i) => <th key={i}>{inline(c.tokens)}</th>)}</tr></thead>
            <tbody>{tb.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{inline(c.tokens)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    }
    case "html":
      return <p>{(t as Tokens.HTML).text}</p>;
    default:
      return "raw" in t ? <p>{String(t.raw)}</p> : null;
  }
}

function inline(tokens: Token[] | undefined): ReactNode[] {
  return (tokens ?? []).map((t, i) => <Fragment key={i}>{inlineToken(t)}</Fragment>);
}

function inlineToken(t: Token): ReactNode {
  switch (t.type) {
    case "text": {
      const x = t as Tokens.Text;
      return x.tokens ? inline(x.tokens) : x.text;
    }
    case "escape":
      return (t as Tokens.Escape).text;
    case "strong":
      return <strong>{inline((t as Tokens.Strong).tokens)}</strong>;
    case "em":
      return <em>{inline((t as Tokens.Em).tokens)}</em>;
    case "del":
      return <del>{inline((t as Tokens.Del).tokens)}</del>;
    case "codespan":
      return <code>{(t as Tokens.Codespan).text}</code>;
    case "br":
      return <br />;
    case "link": {
      const l = t as Tokens.Link;
      const href = safeHref(l.href);
      return href ? <a href={href} rel="nofollow noopener noreferrer ugc" target="_blank">{inline(l.tokens)}</a> : inline(l.tokens);
    }
    case "image": {
      const im = t as Tokens.Image;
      const href = safeHref(im.href);
      return href ? <a href={href} rel="nofollow noopener noreferrer ugc" target="_blank">{im.text || "image"}</a> : im.text;
    }
    case "html":
      return (t as Tokens.HTML).text;
    default:
      return "raw" in t ? String(t.raw) : null;
  }
}
