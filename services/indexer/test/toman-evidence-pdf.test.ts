// The Persian evidence PDF of a disputed toman part: it renders (A4, several
// pages), carries records.json and every original image as attachments whose
// bytes hash to the recorded fingerprints, lays Persian out right to left with
// Persian digits (the bidi pieces), and prints no address but the escrow's.
import { describe, expect, it, vi } from "vitest";
import { inflateSync, deflateSync } from "node:zlib";
import PDFDocument from "pdfkit";
import { keccak256, toHex } from "viem";
import { autoDir, extractEmbeddedFiles, faDate, renderEvidencePdf, visualPieces } from "../src/toman-evidence-pdf.js";
import type { EvidenceFileInput } from "../src/toman-evidence-types.js";

/** A real (tiny) PNG: 24×16 RGB. */
function png(seed: number): Buffer {
  const crc = (b: Buffer) => {
    let c = ~0;
    for (const x of b) {
      c ^= x;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, c]);
  };
  const w = 24;
  const h = 16;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rows.set([(seed * 40 + x) & 255, 120, 200 - y], y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const ESCROW = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const T = 1_798_716_600;
const h = (b: Buffer) => keccak256(toHex(b));

function sample(): EvidenceFileInput {
  const receipt = png(1);
  const evidence = png(2);
  const note = "پول در حساب من نیامده است؛ کد ۴۸۲۹۱۳ در صورتحساب نیست.";
  const cust = { role: "customer" as const, name: "سارا کریمی" };
  const shop = { role: "representative" as const, name: "فروشگاه نیک" };
  const judge = { role: "judge" as const, slot: 1 as const, name: "صرافی آریا" };
  return {
    generatedAt: T + 86_400,
    escrow: { address: ESCROW, chainId: 31337, dealId: "17", partId: 0, parts: 1 },
    flow: 1,
    deal: { rate: "290000", usdt: "5000000", toman: "1450000", method: "card", openedAt: T },
    part: {
      usdt: "5000000",
      toman: "1450000",
      state: "closed",
      reason: 1,
      disputedAt: T + 3600,
      evidenceUntil: T + 3600 + 86_400,
      judge1Until: T + 3600 + 4 * 86_400,
      judge2Until: null,
      result: { toPayee: "2000000", toOwner: "3000000", by: "judge1" },
    },
    parties: [
      { role: "customer", side: "confirmer", name: "سارا کریمی", handle: "sara-x1", checked: { by: "صرافی گلستان", method: "in-person", at: T - 86_400 } },
      { role: "representative", side: "payer", name: "فروشگاه نیک", handle: "shop1-abc", checked: null },
    ],
    judges: [{ slot: 1, name: "صرافی آریا", refusedBy: null }],
    steps: Array.from({ length: 14 }, (_, i) => ({
      at: T + i * 600,
      block: 1200 + i,
      kind: (["opened", "sent", "disputed", "judges-drawn", "evidence", "received-by-silence", "decided", "closed"] as const)[i % 8]!,
      by: i % 2 ? shop : cust,
      ...(i % 3 === 0 ? { ref: h(Buffer.from([i])) } : {}),
      reason: 1 as const,
      names: ["صرافی آریا"],
      amounts: { toPayee: "2000000", toOwner: "3000000" },
    })),
    codes: [{ label: "کد پیگیری", code: "482913", check: "ok" }],
    images: [
      { kind: "receipt", by: shop, at: T + 600, mime: "image/png", bytes: receipt, hash: h(receipt), onChain: { block: 1201, at: T + 600 }, check: "ok" },
      { kind: "evidence", by: cust, at: T + 3600, mime: "image/png", bytes: evidence, hash: h(evidence), onChain: { block: 1202, at: T + 3600 }, check: "ok" },
    ],
    notes: [{ by: cust, at: T + 4000, text: note, hash: keccak256(toHex(note)), onChain: { block: 1203, at: T + 4000 }, check: "ok" }],
    decision: { judge, text: "رسید درست است اما مبلغ آن کمتر است.", hash: `0x${"cd".repeat(32)}`, check: "ok" },
    records: { dealId: "17", partId: 0, state: "closed", toPayee: "2000000", toOwner: "3000000", images: [h(receipt), h(evidence)] },
  };
}

/** Every stream of the PDF, inflated where it is compressed. */
function streams(pdf: Buffer): string[] {
  const s = pdf.toString("latin1");
  const out: string[] = [];
  const re = /<<(.*?)>>\s*stream\r?\n/gs;
  for (let m: RegExpExecArray | null; (m = re.exec(s)); ) {
    const start = m.index + m[0].length;
    const end = s.indexOf("endstream", start);
    const raw = pdf.subarray(start, end);
    try {
      out.push(/FlateDecode/.test(m[1]!) ? inflateSync(raw).toString("latin1") : raw.toString("latin1"));
    } catch {
      out.push(raw.toString("latin1"));
    }
  }
  return out;
}

describe("the evidence PDF", () => {
  it("renders an A4 PDF over several pages with records.json and the original images attached", async () => {
    const x = sample();
    const pdf = await renderEvidencePdf(x);
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const pages = pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? [];
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(pdf.toString("latin1")).toMatch(/\/MediaBox \[0 0 595\.28 841\.89\]/);

    const files = extractEmbeddedFiles(pdf);
    expect(files.map((f) => f.name).sort()).toEqual(["evidence-1.png", "receipt-1.png", "records.json"]);
    expect(JSON.parse(files.find((f) => f.name === "records.json")!.bytes.toString("utf8"))).toEqual(x.records);
    const byName = Object.fromEntries(files.map((f) => [f.name, f.bytes]));
    expect(Buffer.compare(byName["receipt-1.png"]!, x.images[0]!.bytes!)).toBe(0);
    expect(h(byName["evidence-1.png"]!)).toBe(x.images[1]!.hash);
    // The Persian font is embedded (a subset of Vazirmatn).
    expect(pdf.toString("latin1")).toMatch(/\/BaseFont \/[A-Z]{6}\+Vazirmatn/);
  });

  // pdfkit decodes a picture with an alpha channel (colour type 6) or an interlaced one; the others it copies as they are.
  it.each([
    ["with an alpha channel", 25, 6],
    ["interlaced", 28, 1],
  ])("a PNG %s whose pixels do not decode is only attached; the file is still built", async (_, at, value) => {
    const broken = png(3);
    broken[at] = value;
    broken.fill(0, 41, 43); // the zlib header of its IDAT
    const x = sample();
    x.images[1] = { ...x.images[1]!, bytes: broken, hash: h(broken) };
    const pdf = await renderEvidencePdf(x);
    expect(Buffer.compare(extractEmbeddedFiles(pdf).find((f) => f.name === "evidence-1.png")!.bytes, broken)).toBe(0);
    // Only the receipt is drawn.
    expect(streams(pdf).flatMap((t) => t.match(/\/I\d+ Do\b/g) ?? [])).toHaveLength(1);
  });

  it("prints no address but the escrow's, and only fingerprints as 32-byte hex", async () => {
    const x = sample();
    const pdf = await renderEvidencePdf(x);
    const allowed = new Set([...x.steps.map((s) => s.ref), ...x.images.map((i) => i.hash), ...x.notes.map((n) => n.hash), x.decision!.hash].filter(Boolean).map((v) => v!.toLowerCase()));
    // Hex is drawn in Courier (one byte per character): decode every shown string of the page
    // streams (attachments excluded); Vazirmatn's glyph ids decode to control bytes, never to hex.
    const files = new Set(extractEmbeddedFiles(pdf).map((f) => f.bytes.toString("latin1")));
    const shown = streams(pdf)
      .filter((t) => !files.has(t) && /\bTJ\b/.test(t))
      .flatMap((t) => [...t.matchAll(/<([0-9a-fA-F]+)>/g)].map((m) => Buffer.from(m[1]!, "hex").toString("latin1")));
    expect(shown).toContain(ESCROW);
    // A fingerprint may be split over two lines: rebuild them from the visible pieces.
    const hex = shown.filter((t) => /^(0x[0-9a-fA-F]+|[0-9a-f]{20,})$/.test(t));
    const joined: string[] = [];
    for (const piece of hex) {
      if (piece.startsWith("0x")) joined.push(piece);
      else joined[joined.length - 1] += piece;
    }
    for (const v of joined) {
      if (v.toLowerCase() === ESCROW.toLowerCase()) continue;
      expect(v).toMatch(/^0x[0-9a-f]{64}$/);
      expect(allowed.has(v.toLowerCase())).toBe(true);
    }
    expect(joined.length).toBeGreaterThanOrEqual(allowed.size);
  });

  it("breaks one very long word over lines without measuring every prefix of it", async () => {
    const x = sample();
    const word = "ب".repeat(400);
    x.notes[0] = { ...x.notes[0]!, text: word, hash: keccak256(toHex(word)) };
    const measure = vi.spyOn(PDFDocument.prototype, "widthOfString");
    const draw = vi.spyOn(PDFDocument.prototype, "text");
    try {
      await renderEvidencePdf(x);
      const ofWord = (calls: unknown[][]) => calls.map((c) => String(c[0])).filter((t) => /^ب{2,}$/.test(t));
      // Nothing is lost at the breaks, and every line but the last is equally full.
      const lines = ofWord(draw.mock.calls);
      expect(lines.join("")).toBe(word);
      expect(lines.length).toBeGreaterThan(1);
      expect(new Set(lines.slice(0, -1).map((l) => l.length)).size).toBe(1);
      // Each measurement shapes the text again and blocks the server: a few per line, not one per letter.
      expect(ofWord(measure.mock.calls).length).toBeLessThan(lines.length * 40);
    } finally {
      measure.mockRestore();
      draw.mockRestore();
    }
  });

  it("orders mixed Persian and Latin right to left, with Persian digits", () => {
    // Left to right as drawn: the number at the left, then the words; fontkit reverses Arabic-script words itself,
    // so a Persian number is handed over reversed (it comes back in reading order).
    expect(visualPieces("سلام دنیا ۱۲۳", "rtl")).toEqual(["۳۲۱", " ", "دنیا", " ", "سلام"]);
    expect(visualPieces("نماینده: فروشگاه @shop1-abc", "rtl")).toEqual(["@shop1-abc", " ", "فروشگاه", " ", "نماینده:"]);
    // Latin names joined by an Arabic comma: fontkit lays "Attar،" out left to right (its first letter is Latin), so it is not pre-reversed.
    // A note or a judge's reason typed in English reads left to right (its full stop at its end).
    expect(autoDir("I paid at 10:42 from my Melli account.")).toBe("ltr");
    expect(autoDir("۱۰ دی پرداخت شد")).toBe("rtl");
    expect(autoDir("")).toBe("rtl");
    expect(visualPieces("داوران: Sarafi Attar، Sarafi Saadi", "rtl")).toEqual(["Sarafi", " ", "Attar،", " ", "Sarafi", " ", "Saadi", " ", "داوران:"]);
    expect(visualPieces("0xabc", "ltr")).toEqual(["0xabc"]);
    expect(faDate(T)).toMatch(/^[\u0600-\u06FF\u200c ]+ [۰-۹]+ [\u0600-\u06FF]+ [۰-۹]{4}، ساعت [۰-۹]{2}:[۰-۹]{2}$/);
  });
});
