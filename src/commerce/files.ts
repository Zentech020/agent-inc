import { strToU8, zipSync } from "fflate";
import { marked, type Token, type Tokens } from "marked";
import PDFDocument from "pdfkit";

export type FileFormat = "md" | "pdf" | "zip";

export interface SourceFile { name: string; content: string }

export interface BuiltFile {
  filename: string;
  format: FileFormat;
  contentType: string;
  bytes: Uint8Array;
  source: SourceFile[];
}

export const MAX_SOURCE_CHARS = 200_000;
export const MAX_ZIP_FILES = 20;

/** Safe file names: letters, digits, dot, dash, underscore; no paths. */
export function safeFilename(name: string, ext: string): string {
  const base = name
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80) || "file";
  return `${base}.${ext}`;
}

/** Build the downloadable file the agent wrote. Rendering happens in code: no model tokens. */
export async function buildProductFile(input: { format: FileFormat; filename: string; files: SourceFile[] }): Promise<BuiltFile> {
  const files = input.files.map((f) => ({ name: safeFilename(f.name, "md"), content: f.content }));
  const total = files.reduce((n, f) => n + f.content.length, 0);
  if (files.length === 0) throw new Error("At least one file is required");
  if (total > MAX_SOURCE_CHARS) throw new Error(`Content is ${total} chars; the limit is ${MAX_SOURCE_CHARS}`);
  if (input.format !== "zip" && files.length > 1) throw new Error(`Format "${input.format}" takes exactly one file; use "zip" for several`);
  if (files.length > MAX_ZIP_FILES) throw new Error(`At most ${MAX_ZIP_FILES} files per zip`);

  switch (input.format) {
    case "md":
      return {
        filename: safeFilename(input.filename, "md"), format: "md", contentType: "text/markdown; charset=utf-8",
        bytes: strToU8(files[0]!.content), source: files,
      };
    case "pdf":
      return {
        filename: safeFilename(input.filename, "pdf"), format: "pdf", contentType: "application/pdf",
        bytes: await markdownToPdf(files[0]!.content), source: files,
      };
    case "zip": {
      const names = new Set<string>();
      const entries: Record<string, Uint8Array> = {};
      for (const f of files) {
        if (names.has(f.name)) throw new Error(`Duplicate file name in zip: ${f.name}`);
        names.add(f.name);
        entries[f.name] = strToU8(f.content);
      }
      return {
        filename: safeFilename(input.filename, "zip"), format: "zip", contentType: "application/zip",
        bytes: zipSync(entries, { level: 9 }), source: files,
      };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Markdown → PDF with pdfkit's built-in fonts (WinAnsi). Characters they can't draw are replaced.

const WINANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");

function pdfSafe(s: string): string {
  return s
    .replace(/[‐-‒]/g, "-")
    .replace(/ /g, " ")
    .replace(/[^\n\t\x20-\x7e\xa0-\xff]/g, (ch) => (WINANSI_EXTRA.has(ch) ? ch : ""));
}

const FONT = { regular: "Helvetica", bold: "Helvetica-Bold", italic: "Helvetica-Oblique", boldItalic: "Helvetica-BoldOblique", mono: "Courier" };
const HEADING_SIZES = [22, 17, 14, 12, 11, 11];

type Run = { text: string; font: string; link?: string };

function inlineRuns(tokens: Token[] | undefined, bold = false, italic = false, link?: string): Run[] {
  const font = () => (bold && italic ? FONT.boldItalic : bold ? FONT.bold : italic ? FONT.italic : FONT.regular);
  const out: Run[] = [];
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "strong": out.push(...inlineRuns((t as Tokens.Strong).tokens, true, italic, link)); break;
      case "em": out.push(...inlineRuns((t as Tokens.Em).tokens, bold, true, link)); break;
      case "codespan": out.push({ text: (t as Tokens.Codespan).text, font: FONT.mono, link }); break;
      case "link": out.push(...inlineRuns((t as Tokens.Link).tokens, bold, italic, (t as Tokens.Link).href)); break;
      case "br": out.push({ text: "\n", font: font(), link }); break;
      case "del": out.push(...inlineRuns((t as Tokens.Del).tokens, bold, italic, link)); break;
      default: {
        const anyT = t as { tokens?: Token[]; text?: string; raw: string };
        if (anyT.tokens?.length) out.push(...inlineRuns(anyT.tokens, bold, italic, link));
        else out.push({ text: decodeEntities(anyT.text ?? anyT.raw), font: font(), link });
      }
    }
  }
  return out;
}

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function writeRuns(doc: PDFKit.PDFDocument, runs: Run[], opts: { size: number; indent?: number; color?: string }) {
  const x = doc.page.margins.left + (opts.indent ?? 0);
  const width = doc.page.width - doc.page.margins.right - x;
  doc.fontSize(opts.size).fillColor(opts.color ?? "#111111");
  const clean = runs.map((r) => ({ ...r, text: pdfSafe(r.text) })).filter((r) => r.text.length > 0);
  if (clean.length === 0) return;
  clean.forEach((r, i) => {
    doc.font(r.font);
    const continued = i < clean.length - 1;
    const opt = { continued, width, link: r.link ?? null, underline: Boolean(r.link) };
    if (i === 0) doc.text(r.text, x, doc.y, opt);
    else doc.text(r.text, opt);
  });
}

function renderBlocks(doc: PDFKit.PDFDocument, tokens: Token[], indent = 0) {
  for (const t of tokens) {
    switch (t.type) {
      case "heading": {
        const h = t as Tokens.Heading;
        doc.moveDown(h.depth <= 2 ? 0.8 : 0.5);
        writeRuns(doc, inlineRuns(h.tokens, true), { size: HEADING_SIZES[h.depth - 1] ?? 11, indent });
        doc.moveDown(0.3);
        break;
      }
      case "paragraph":
        writeRuns(doc, inlineRuns((t as Tokens.Paragraph).tokens), { size: 11, indent });
        doc.moveDown(0.6);
        break;
      case "text":
        writeRuns(doc, inlineRuns((t as Tokens.Text).tokens ?? [{ type: "text", raw: t.raw, text: (t as Tokens.Text).text } as Token]), { size: 11, indent });
        break;
      case "list": {
        const l = t as Tokens.List;
        l.items.forEach((item, i) => {
          const marker = l.ordered ? `${(Number(l.start) || 1) + i}.` : item.task ? (item.checked ? "[x]" : "[ ]") : "•";
          const [first, ...rest] = item.tokens;
          const firstRuns = first && (first.type === "text" || first.type === "paragraph")
            ? inlineRuns((first as Tokens.Text).tokens ?? [{ type: "text", raw: first.raw, text: first.raw } as Token])
            : [];
          writeRuns(doc, [{ text: `${marker} `, font: FONT.regular }, ...firstRuns], { size: 11, indent: indent + 6 });
          const remaining = firstRuns.length ? rest : item.tokens;
          if (remaining.length) renderBlocks(doc, remaining, indent + 18);
        });
        doc.moveDown(0.4);
        break;
      }
      case "code": {
        const c = t as Tokens.Code;
        doc.moveDown(0.2);
        doc.font(FONT.mono).fontSize(9).fillColor("#333333")
          .text(pdfSafe(c.text), doc.page.margins.left + indent + 10, doc.y, { width: doc.page.width - doc.page.margins.right - doc.page.margins.left - indent - 20 });
        doc.moveDown(0.6);
        break;
      }
      case "blockquote":
        renderBlocks(doc, (t as Tokens.Blockquote).tokens, indent + 16);
        break;
      case "hr": {
        doc.moveDown(0.3);
        const y = doc.y;
        doc.moveTo(doc.page.margins.left, y).lineTo(doc.page.width - doc.page.margins.right, y).strokeColor("#cccccc").stroke();
        doc.moveDown(0.6);
        break;
      }
      case "table": {
        const tb = t as Tokens.Table;
        const row = (cells: Tokens.TableCell[], bold: boolean) =>
          writeRuns(doc, cells.flatMap((c, i) => [...(i ? [{ text: "  |  ", font: FONT.regular }] : []), ...inlineRuns(c.tokens, bold)]), { size: 10, indent });
        row(tb.header, true);
        tb.rows.forEach((r) => row(r, false));
        doc.moveDown(0.6);
        break;
      }
      case "space":
        break;
      default:
        if (t.raw.trim()) {
          writeRuns(doc, [{ text: t.raw, font: FONT.regular }], { size: 11, indent });
          doc.moveDown(0.4);
        }
    }
  }
}

export function markdownToPdf(markdown: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 56, info: { Creator: "agent-arena", Producer: "agent-arena" } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    doc.on("error", reject);
    try {
      renderBlocks(doc, marked.lexer(markdown));
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
