/**
 * A deliberately tiny "markdown-like" parser for help-article bodies. It knows
 * three things — paragraphs, lists ("- " bullets or "1. " steps) and **bold** —
 * and returns plain data. The renderer turns that data into React elements, so
 * translated text is never injected as HTML (no dangerouslySetInnerHTML).
 */
export type Inline = { text: string; bold: boolean };
export type Block =
  | { kind: "p"; parts: Inline[] }
  | { kind: "ul"; items: Inline[][] }
  | { kind: "ol"; items: Inline[][] };

const BULLET = /^\s*[-•]\s+/;
const STEP = /^\s*\d+[.)]\s+/;

/** Split on **bold** pairs; an unmatched trailing ** stays literal text. */
export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  const pieces = s.split("**");
  const balanced = pieces.length % 2 === 1;
  pieces.forEach((text, i) => {
    if (!text) return;
    const bold = balanced && i % 2 === 1;
    if (!balanced && i === pieces.length - 1 && i > 0) {
      out.push({ text: `**${text}`, bold: false });
      return;
    }
    out.push({ text, bold });
  });
  return out;
}

export function parseBody(body: string): Block[] {
  const blocks: Block[] = [];
  for (const chunk of body.replace(/\r\n/g, "\n").split(/\n\s*\n/)) {
    const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    let i = 0;
    while (i < lines.length) {
      const kind = BULLET.test(lines[i]) ? "ul" : STEP.test(lines[i]) ? "ol" : "p";
      if (kind === "p") {
        const para: string[] = [];
        while (i < lines.length && !BULLET.test(lines[i]) && !STEP.test(lines[i])) para.push(lines[i++]);
        blocks.push({ kind: "p", parts: parseInline(para.join(" ")) });
      } else {
        const re = kind === "ul" ? BULLET : STEP;
        const items: Inline[][] = [];
        while (i < lines.length && re.test(lines[i])) items.push(parseInline(lines[i++].replace(re, "")));
        blocks.push({ kind, items });
      }
    }
  }
  return blocks;
}
