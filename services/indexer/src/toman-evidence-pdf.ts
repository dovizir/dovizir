/**
 * The evidence file of a disputed toman part: one Persian PDF for legal use,
 * rebuilt after every step (toman-disputes.ts builds the input and checks
 * every fingerprint against the escrow; this file only prints).
 *
 * Persian is drawn with Vazirmatn (SIL Open Font License 1.1, assets/fonts/
 * OFL.txt). pdfkit shapes Arabic script through fontkit (joining forms) and
 * reverses an Arabic run itself, but it does not run the bidi algorithm: each
 * line here is split into bidi runs (bidi-js), the runs are put in visual
 * order and drawn one by one, right-aligned. Numbers are Persian digits;
 * dates are Solar Hijri in Tehran time.
 *
 * Attached to the PDF: records.json (the same records, machine readable) and
 * every image's original file, so anyone can hash the files themselves.
 */
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import PDFDocument from "pdfkit";
import bidiFactory from "bidi-js";
import type {
  DisputeReason,
  EvidenceFileInput,
  EvidenceRole,
  EvidenceSide,
  HashCheck,
  StepActor,
  StepKind,
} from "./toman-evidence-types.js";

const FONT_DIR = new URL("../assets/fonts/", import.meta.url);
let fonts: { regular: Buffer; bold: Buffer } | null = null;
function loadFonts() {
  fonts ??= {
    regular: readFileSync(new URL("Vazirmatn-Regular.ttf", FONT_DIR)),
    bold: readFileSync(new URL("Vazirmatn-Bold.ttf", FONT_DIR)),
  };
  return fonts;
}

const bidi = bidiFactory();

// ------------------------------------------------------------------ Persian words

const FLOW: Record<1 | 2 | 3 | 4, string> = {
  1: "فروش حواله نزد نماینده",
  2: "خرید حواله نزد نماینده",
  3: "سفارش بزرگ فروش حواله",
  4: "سفارش بزرگ خرید حواله",
};
const METHOD: Record<string, string> = {
  card: "کارت به کارت",
  pol: "پل",
  paya: "پایا",
  satna: "ساتنا",
  pos: "کارتخوان",
  transfer: "انتقال بانکی",
  cash: "نقد",
};
const STATE: Record<string, string> = {
  waiting: "در انتظار پرداخت تومان",
  sent: "پرداخت اعلام شده، در انتظار تأیید",
  confirmed: "رسیدن تومان تأیید شده",
  disputed: "در اختلاف",
  undecided: "بی‌تصمیم: فقط با امضای هر دو طرف تقسیم می‌شود",
  closed: "بسته شده",
};
const REASON: Record<DisputeReason, string> = {
  0: "خودکار، پس از سه روز بی‌پاسخ",
  1: "پول نرسیده",
  2: "مبلغ اشتباه",
  3: "کارت اشتباه",
  4: "رسید جعلی به نظر می‌رسد",
};
const ROLE: Record<EvidenceRole | "judge" | "keeper" | "anyone", string> = {
  customer: "مشتری",
  representative: "نماینده",
  sarraf: "صراف",
  judge: "داور",
  keeper: "سامانه‌ی خودکار",
  anyone: "یک نفر",
};
const SIDE: Record<EvidenceSide, string> = { payer: "پرداخت‌کننده‌ی تومان", confirmer: "گیرنده‌ی تومان" };
const RESULT_BY: Record<string, string> = {
  judge1: "تصمیم داور اول",
  judge2: "تصمیم داور دوم",
  split: "تقسیمی که هر دو طرف امضا کردند",
  "payer-gave-way": "پرداخت‌کننده کوتاه آمد و حواله به صاحبش برگشت",
  "confirmer-gave-way": "گیرنده کوتاه آمد و رسیدن تومان را تأیید کرد",
  paid: "تأیید و پرداخت شد",
};
const CHECKED_BY: Record<string, string> = {
  "in-person": "حضوری",
  service: "سرویس احراز هویت",
  maintainer: "نام تجاری ثبت‌شده نزد نگه‌دارنده",
};

// ------------------------------------------------------------------ numbers and dates

const nf = new Intl.NumberFormat("fa-IR", { useGrouping: true });
/** Persian digits; any digits in a string become Persian. */
const faDigits = (s: string) => s.replace(/[0-9]/g, (d) => String.fromCharCode(0x06f0 + Number(d)));
const num = (n: number | bigint | string) => nf.format(typeof n === "string" ? BigInt(n) : n);
/** USDT base units (6 dp) → «۱٬۲۳۴٫۵ USDT» without trailing zeros. */
function usdt(base: string): string {
  const v = BigInt(base);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "−" : ""}${nf.format(whole)}${frac ? `٫${faDigits(frac)}` : ""} دلار (USDT)`;
}
/** Ids and block numbers: Persian digits, no grouping. */
const id = (n: number | bigint | string) => faDigits(String(n));
const toman = (t: string) => `${num(t)} تومان`;

const dateFmt = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
  timeZone: "Asia/Tehran",
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
/** «پنجشنبه ۱۰ دی ۱۴۰۵، ساعت ۱۴:۳۰» (Tehran time). */
export function faDate(unix: number): string {
  const p = Object.fromEntries(dateFmt.formatToParts(new Date(unix * 1000)).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month} ${p.year}، ساعت ${p.hour}:${p.minute}`;
}
const shortFmt = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
  timeZone: "Asia/Tehran",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
function faDateShort(unix: number): string {
  const p = Object.fromEntries(shortFmt.formatToParts(new Date(unix * 1000)).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month} ${p.year}، ${p.hour}:${p.minute}`;
}

const actor = (a: StepActor) => {
  const role = a.role === "judge" ? (a.slot === 2 ? "داور دوم" : a.slot === 1 ? "داور اول" : ROLE.judge) : ROLE[a.role];
  return a.name ? `${role}: ${a.name}` : role;
};
const names = (xs: (string | null)[] | undefined) => (xs ?? []).map((n) => n ?? "بی‌نام").join("، ");
const split = (a?: { toPayee: string; toOwner: string }) => (a ? `${usdt(a.toPayee)} به دریافت‌کننده‌ی حواله و ${usdt(a.toOwner)} برگشت به صاحب حواله` : "");

function stepText(kind: StepKind, s: EvidenceFileInput["steps"][number]): string {
  switch (kind) {
    case "opened":
      return "حواله به قرارداد امانت سپرده شد";
    case "assigned":
      return "این بخش به نماینده سپرده شد";
    case "sent":
      return "پرداخت تومان اعلام شد (رسید و کد پیگیری)";
    case "confirmed":
      return "رسیدن تومان تأیید شد";
    case "disputed":
      return `اعلام مشکل: ${REASON[s.reason ?? 1]}`;
    case "received-by-silence":
      return "دریافت‌کننده‌ی تومان در مهلت سه‌روزه پاسخی نداد و تومان رسیده فرض شد";
    case "auto-disputed":
      return "سه روز بی‌پاسخ گذشت و اختلاف خودبه‌خود باز شد (رسید همراه با کد پیگیری ثبت نشده بود)";
    case "evidence":
      return "شاهد افزوده شد";
    case "judges-drawn":
      return s.names?.some((n) => n) ? `داوران به قرعه انتخاب شدند: ${names(s.names)}` : "قرعه‌کشی شد و داوری پیدا نشد";
    case "judge-refused":
      return `یک داور رد شد: ${names(s.names)}`;
    case "decided":
      return `داور تقسیم کرد: ${split(s.amounts)}`;
    case "split":
      return `تقسیم با امضای هر دو طرف: ${split(s.amounts)}`;
    case "returned":
      return "پرداخت‌کننده کوتاه آمد و حواله به صاحبش برگشت";
    case "undecided":
      return "هیچ داوری در مهلت تصمیم نگرفت؛ بخش بی‌تصمیم شد";
    case "closed":
      return s.amounts ? `بخش بسته شد: ${split(s.amounts)}` : "بخش بسته شد";
    case "paid":
      return "حواله‌ی بخش‌های تأییدشده پرداخت شد";
  }
}

function checkText(c: HashCheck, block?: number): string {
  switch (c) {
    case "ok":
      return block !== undefined ? `همان فایلی است که در قرارداد ثبت شده (بلوک ${id(block)})` : "همان است که در قرارداد ثبت شده";
    case "changed":
      return "با اثر ثبت‌شده در قرارداد یکی نیست";
    case "missing":
      return "فایل در دسترس نیست";
    case "not-on-chain":
      return "در قرارداد ثبت نشده است";
  }
}

// ------------------------------------------------------------------ the bidi line writer

const HEX = /^0x[0-9a-fA-F]+$/;

/**
 * One line as the strings to hand pdfkit, left to right: the bidi algorithm
 * (bidi-js) orders the runs; pdfkit lays text out word by word and fontkit
 * reverses a word that holds Arabic script (and nothing else), so each word
 * is its own piece, pre-reversed where fontkit would get it wrong (Persian
 * digits in a left-to-right number, punctuation alone in a right-to-left run).
 * Spaces are pieces of their own (only their width is used).
 */
export function visualPieces(text: string, dir: "rtl" | "ltr"): string[] {
  if (text === "") return [];
  // A handle (@name) reads as one left-to-right unit, its @ in front: isolate it.
  const line = text.replace(/@[A-Za-z0-9_.-]+/g, (m) => `\u2066${m}\u2069`);
  const emb = bidi.getEmbeddingLevels(line, dir);
  const { levels } = emb;
  // UTF-16 indices (bidi-js works on them too), reordered into visual order.
  const idx = Array.from({ length: line.length }, (_, i) => i);
  for (const [s, e] of bidi.getReorderSegments(line, emb)) {
    const part = idx.slice(s, e + 1).reverse();
    idx.splice(s, e - s + 1, ...part);
  }
  // Consecutive visual characters of one level whose logical indices are contiguous.
  const groups: { level: number; from: number; to: number }[] = [];
  for (const i of idx) {
    const lv = levels[i]!;
    const g = groups[groups.length - 1];
    if (g && g.level === lv && (lv % 2 === 1 ? i === g.from - 1 : i === g.to + 1)) {
      if (lv % 2 === 1) g.from = i;
      else g.to = i;
    } else groups.push({ level: lv, from: i, to: i });
  }
  const mirror = bidi.getMirroredCharactersMap(line, levels);
  const out: string[] = [];
  for (const g of groups) {
    let logical = "";
    for (let i = g.from; i <= g.to; i++) logical += mirror.get(i) ?? line[i];
    logical = logical.replace(/[\u2066-\u2069]/g, "");
    if (logical === "") continue;
    const rtl = g.level % 2 === 1;
    const pieces = logical.split(/( +)/).filter((t) => t.length > 0);
    if (rtl) pieces.reverse();
    for (const piece of pieces) {
      if (/^ +$/.test(piece)) out.push(piece);
      else out.push(rtl === fontkitReverses(piece) ? piece : [...piece].reverse().join(""));
    }
  }
  return out;
}

/**
 * Whether fontkit lays `piece` out right to left: it takes the script of the
 * first character that has one (not punctuation, spaces or ASCII digits), so
 * "،Attar" (an Arabic comma, then Latin) is laid out left to right.
 */
export function fontkitReverses(piece: string): boolean {
  for (const ch of piece) {
    if (/\p{Script=Arabic}/u.test(ch)) return true;
    if (/[\p{L}\p{M}\p{N}]/u.test(ch) && !/[0-9]/.test(ch)) return false;
  }
  return false;
}

/** A typed text's own direction (as dir="auto"): its first strong letter decides; Persian by default. */
export function autoDir(text: string): "rtl" | "ltr" {
  for (const ch of text) {
    if (/[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(ch) && /\p{L}/u.test(ch)) return "rtl";
    if (/\p{L}/u.test(ch)) return "ltr";
  }
  return "rtl";
}

interface Run {
  text: string; // what to hand pdfkit (it reverses a run with Arabic script)
  width: number;
}

type Doc = PDFKit.PDFDocument;

const INK = "#111111";
const MUTED = "#555555";
const RULE = "#BBBBBB";
const FILL = "#F2F2F2";

class Writer {
  y: number;
  readonly left: number;
  readonly right: number;
  constructor(
    readonly doc: Doc,
    readonly top: number,
    readonly bottom: number,
  ) {
    this.left = doc.page.margins.left;
    this.right = doc.page.width - doc.page.margins.right;
    this.y = top;
  }
  get width() {
    return this.right - this.left;
  }

  font(bold: boolean, size: number, text?: string) {
    // Fingerprints and the contract address: Courier (built in, monospace), so 66 hex digits fit a line.
    if (text !== undefined && HEX.test(text)) this.doc.font("Courier").fontSize(size);
    else this.doc.font(bold ? "fa-bold" : "fa").fontSize(size);
  }

  /** The visual runs of one line, in left-to-right drawing order. */
  runs(line: string, dir: "rtl" | "ltr"): Run[] {
    return visualPieces(line, dir).map((t) =>
      /^ +$/.test(t) ? { text: "", width: this.doc.widthOfString(" ") * t.length } : { text: t, width: this.doc.widthOfString(t) },
    );
  }

  measure(s: string): number {
    return this.doc.widthOfString(s);
  }

  /** Greedy word wrap of a paragraph into lines that fit `width`. LTR hex/latin may break inside a word. */
  wrap(text: string, width: number, breakAnywhere = false): string[] {
    const lines: string[] = [];
    for (const para of text.split("\n")) {
      const words = para.split(/ +/).filter((w) => w.length > 0);
      const first = lines.length;
      let cur = "";
      for (let w of words) {
        const cand = cur ? `${cur} ${w}` : w;
        if (this.measure(cand) <= width) {
          cur = cand;
          continue;
        }
        if (cur) lines.push(cur);
        cur = "";
        if (HEX.test(w) && this.measure(w) > width) {
          // A fingerprint: equal pieces, so it reads as one value.
          const n = Math.ceil(this.measure(w) / width);
          const size = Math.ceil(w.length / n);
          for (let i = 0; i < w.length; i += size) lines.push(w.slice(i, i + size));
          continue;
        }
        // A single word wider than the line: break it by characters.
        while (this.measure(w) > width && (breakAnywhere || w.length > 12)) {
          // Binary search: each measurement shapes the text again, so never try every prefix.
          let k = 1;
          for (let over = w.length; over - k > 1; ) {
            const mid = (k + over) >> 1;
            if (this.measure(w.slice(0, mid)) > width) over = mid;
            else k = mid;
          }
          lines.push(w.slice(0, k));
          w = w.slice(k);
        }
        cur = w;
      }
      if (cur || lines.length === first) lines.push(cur);
    }
    return lines;
  }

  /** Draw one already-fitting line, right-aligned in [x0, x1] (or left-aligned for LTR). */
  drawLine(line: string, x0: number, x1: number, y: number, dir: "rtl" | "ltr", align?: "right" | "left" | "center") {
    const runs = this.runs(line, dir);
    const total = runs.reduce((s, r) => s + r.width, 0);
    const a = align ?? (dir === "rtl" ? "right" : "left");
    let x = a === "right" ? x1 - total : a === "center" ? (x0 + x1 - total) / 2 : x0;
    for (const r of runs) {
      if (r.text) this.doc.text(r.text, x, y, { lineBreak: false });
      x += r.width;
    }
  }

  lineHeight(size: number) {
    return size * 1.75;
  }

  /** Height a paragraph will take in a box of `width`. */
  heightOf(text: string, width: number, size: number, bold = false, dir: "rtl" | "ltr" = "rtl") {
    this.font(bold, size, text);
    return this.wrap(text, width, dir === "ltr").length * this.lineHeight(size);
  }

  /** Draw a paragraph in [x0, x1] from y; returns the height used. */
  box(text: string, x0: number, x1: number, y: number, o: { size: number; bold?: boolean; color?: string; dir?: "rtl" | "ltr"; align?: "right" | "left" | "center" }) {
    const dir = o.dir ?? "rtl";
    this.font(!!o.bold, o.size, text);
    this.doc.fillColor(o.color ?? INK);
    const lines = this.wrap(text, x1 - x0, dir === "ltr");
    const lh = this.lineHeight(o.size);
    lines.forEach((l, i) => this.drawLine(l, x0, x1, y + i * lh, dir, o.align));
    return lines.length * lh;
  }

  ensure(h: number) {
    if (this.y + h > this.bottom) this.newPage();
  }

  newPage() {
    this.doc.addPage();
    this.y = this.top;
  }

  para(text: string, o: { size?: number; bold?: boolean; color?: string; dir?: "rtl" | "ltr"; gap?: number } = {}) {
    const size = o.size ?? 10;
    const h = this.heightOf(text, this.width, size, o.bold, o.dir);
    this.ensure(h);
    this.box(text, this.left, this.right, this.y, { size, bold: o.bold, color: o.color, dir: o.dir });
    this.y += h + (o.gap ?? 4);
  }

  /** A section title; `keep` = room the first content needs on the same page. */
  heading(text: string, keep = 40) {
    this.ensure(40 + keep);
    this.y += 8;
    this.box(text, this.left, this.right, this.y, { size: 12.5, bold: true });
    this.y += this.lineHeight(12.5);
    this.doc.moveTo(this.left, this.y).lineTo(this.right, this.y).lineWidth(0.6).strokeColor(RULE).stroke();
    this.y += 6;
  }

  /** Label (right column) and value rows. `ltr` values (hex) are drawn left to right. */
  kv(rows: [string, string, ("rtl" | "ltr")?][]) {
    const labelW = 150;
    const gap = 12;
    for (const [label, value, dir] of rows) {
      const vx1 = this.right - labelW - gap;
      const hl = this.heightOf(label, labelW, 9.5, false);
      const vs = HEX.test(value) ? 8.5 : 10;
      const hv = this.heightOf(value, vx1 - this.left, vs, false, dir ?? "rtl");
      const h = Math.max(hl, hv);
      this.ensure(h + 2);
      this.box(label, this.right - labelW, this.right, this.y, { size: 9.5, color: MUTED });
      this.box(value, this.left, vx1, this.y + (vs < 10 ? 1.5 : 0), { size: vs, dir: dir ?? "rtl", align: "right" });
      this.y += h + 2;
    }
    this.y += 4;
  }

  /** A table, columns from right to left; header repeated on a new page; a row never splits. */
  table(cols: { title: string; width: number }[], rows: { cells: { text: string; dir?: "rtl" | "ltr"; size?: number; color?: string }[][] }[]) {
    const pad = 5;
    const xs: [number, number][] = [];
    let x = this.right;
    for (const c of cols) {
      xs.push([x - c.width, x]);
      x -= c.width;
    }
    const header = () => {
      const h = this.lineHeight(9) + 2 * pad - 2;
      this.ensure(h + 30);
      this.doc.rect(this.left, this.y, this.width, h).fillColor(FILL).fill();
      cols.forEach((c, i) => this.box(c.title, xs[i]![0] + pad, xs[i]![1] - pad, this.y + pad - 1, { size: 9, bold: true }));
      this.y += h;
    };
    header();
    for (const r of rows) {
      const hs = r.cells.map((cell, i) =>
        cell.reduce((s, p) => s + this.heightOf(p.text, xs[i]![1] - xs[i]![0] - 2 * pad, p.size ?? 9, false, p.dir ?? "rtl"), 0),
      );
      const h = Math.max(...hs) + 2 * pad;
      if (this.y + h > this.bottom) {
        this.newPage();
        header();
      }
      r.cells.forEach((cell, i) => {
        let yy = this.y + pad;
        for (const p of cell) yy += this.box(p.text, xs[i]![0] + pad, xs[i]![1] - pad, yy, { size: p.size ?? 9, dir: p.dir, color: p.color, align: "right" });
      });
      this.y += h;
      this.doc.moveTo(this.left, this.y).lineTo(this.right, this.y).lineWidth(0.4).strokeColor(RULE).stroke();
    }
    this.y += 8;
  }

  /** A ✓ or ✗ drawn as vector marks (Vazirmatn has neither glyph), size ~ text size, at (x, y) top-left. */
  mark(ok: boolean, x: number, y: number, s = 9) {
    const d = this.doc;
    d.save().lineWidth(1.3).strokeColor(ok ? "#1B7F3B" : "#B3261E");
    if (ok) d.moveTo(x, y + s * 0.55).lineTo(x + s * 0.35, y + s * 0.9).lineTo(x + s, y + s * 0.15).stroke();
    else d.moveTo(x, y + s * 0.15).lineTo(x + s * 0.8, y + s * 0.9).moveTo(x + s * 0.8, y + s * 0.15).lineTo(x, y + s * 0.9).stroke();
    d.restore();
  }

  /** A check line: a mark at the right, then the words. */
  check(c: HashCheck, text: string) {
    const size = 9.5;
    const h = this.heightOf(text, this.width - 18, size);
    this.ensure(h);
    if (c === "ok" || c === "changed") this.mark(c === "ok", this.right - 10, this.y + 5, 9);
    this.box(text, this.left, this.right - 16, this.y, { size, color: c === "ok" ? "#1B7F3B" : c === "changed" ? "#B3261E" : MUTED });
    this.y += h + 2;
  }

  /** A fingerprint (bytes32 hex), left to right, with its label. */
  fingerprint(label: string, hex: string) {
    this.kv([[label, hex, "ltr"]]);
    this.y -= 4;
  }
}

// ------------------------------------------------------------------ the document

const extOf = (mime: string) => (mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "bin");
const drawable = (mime: string, b: Buffer | null) =>
  !!b && ((mime === "image/png" && b[0] === 0x89 && b[1] === 0x50) || (mime === "image/jpeg" && b[0] === 0xff && b[1] === 0xd8));

/** A picture as pdfkit opens it (not in its types). */
type PdfImage = { width: number; height: number; obj: { end(): void } | null; embed(doc: unknown): void };

export async function renderEvidencePdf(x: EvidenceFileInput): Promise<Buffer> {
  const f = loadFonts();
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 54, bottom: 60, left: 48, right: 48 },
    bufferPages: true,
    info: { Title: "پرونده‌ی شواهد معامله‌ی تومان", Producer: "Dovizir", Creator: "Dovizir", CreationDate: new Date(x.generatedAt * 1000) },
    lang: "fa-IR",
  } as PDFKit.PDFDocumentOptions);
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((res, rej) => {
    doc.on("end", () => res(Buffer.concat(chunks)));
    doc.on("error", rej);
  });
  doc.registerFont("fa", f.regular);
  doc.registerFont("fa-bold", f.bold);
  const w = new Writer(doc, doc.page.margins.top, doc.page.height - doc.page.margins.bottom);

  // Header.
  w.box("پرونده‌ی شواهد معامله‌ی تومان — دوویزیر", w.left, w.right, w.y, { size: 17, bold: true });
  w.y += w.lineHeight(17);
  w.para(`ساخته‌شده در ${faDate(x.generatedAt)} (به وقت تهران)`, { size: 10, color: MUTED, gap: 0 });
  w.para("این پرونده پس از هر مرحله دوباره ساخته می‌شود. پرونده‌ای که تاریخ تازه‌تری دارد جای این یکی را می‌گیرد.", { size: 9.5, color: MUTED });

  // 1 the deal.
  w.heading("۱. معامله");
  w.kv([
    ["نوع معامله", FLOW[x.flow]],
    ["نرخ", `${num(x.deal.rate)} تومان برای هر دلار (USDT)`],
    ["کل معامله", `${usdt(x.deal.usdt)}، برابر ${toman(x.deal.toman)}`],
    ["روش پرداخت تومان", x.deal.method ? (METHOD[x.deal.method] ?? x.deal.method) : "—"],
    ["زمان شروع", faDate(x.deal.openedAt)],
  ]);

  // 2 this part.
  const p = x.part;
  w.heading(`۲. بخش ${num(x.escrow.partId + 1)} از ${num(x.escrow.parts)}`);
  const partRows: [string, string, ("rtl" | "ltr")?][] = [
    ["مبلغ این بخش", `${usdt(p.usdt)}${p.toman ? `، برابر ${toman(p.toman)}` : ""}`],
    ["وضعیت", STATE[p.state] ?? p.state],
  ];
  if (p.reason !== null) partRows.push(["دلیل اختلاف", REASON[p.reason]]);
  if (p.disputedAt) partRows.push(["شروع اختلاف", faDate(p.disputedAt)]);
  if (p.evidenceUntil) partRows.push(["مهلت افزودن شاهد", `تا ${faDate(p.evidenceUntil)}`]);
  if (p.judge1Until) partRows.push(["مهلت داور اول", `تا ${faDate(p.judge1Until)}`]);
  if (p.judge2Until) partRows.push(["مهلت داور دوم", `تا ${faDate(p.judge2Until)}`]);
  if (p.result)
    partRows.push(
      ["نتیجه", RESULT_BY[p.result.by] ?? p.result.by],
      ["به دریافت‌کننده‌ی حواله", usdt(p.result.toPayee)],
      ["برگشت به صاحب حواله", usdt(p.result.toOwner)],
    );
  w.kv(partRows);

  // 3 the parties.
  w.heading("۳. طرف‌ها");
  w.table(
    [
      { title: "نقش", width: 110 },
      { title: "نام", width: 140 },
      { title: "نام بررسی‌شده", width: w.width - 250 },
    ],
    x.parties.map((q) => ({
      cells: [
        [{ text: ROLE[q.role] }, ...(q.side ? [{ text: SIDE[q.side], size: 8, color: MUTED }] : [])],
        [{ text: q.name ?? "—" }, ...(q.handle ? [{ text: `@${q.handle}`, size: 8, color: MUTED, dir: "ltr" as const }] : [])],
        [
          {
            text: q.checked
              ? `${CHECKED_BY[q.checked.method] ?? q.checked.method}${q.checked.by ? `، به دست ${q.checked.by}` : ""}، ${faDate(q.checked.at)}`
              : "بررسی نشده",
          },
        ],
      ],
    })),
  );

  // 4 the judges.
  w.heading("۴. داوران");
  if (x.judges.length === 0) w.para("هنوز داوری انتخاب نشده است.", { color: MUTED });
  else
    w.table(
      [
        { title: "داور", width: 110 },
        { title: "نام", width: 200 },
        { title: "رد شده", width: w.width - 310 },
      ],
      x.judges.map((j) => ({
        cells: [[{ text: j.slot === 1 ? "داور اول" : "داور دوم" }], [{ text: j.name ?? "—" }], [{ text: j.refusedBy ? `به درخواست ${SIDE[j.refusedBy]}` : "خیر" }]],
      })),
    );

  // 5 the timeline.
  w.heading("۵. مراحل، به ترتیب زمان", 80);
  w.table(
    [
      { title: "زمان", width: 118 },
      { title: "چه کسی", width: 112 },
      { title: "چه شد", width: w.width - 118 - 112 - 54 },
      { title: "بلوک", width: 54 },
    ],
    x.steps.map((s) => ({
      cells: [
        [{ text: faDateShort(s.at) }],
        [{ text: actor(s.by) }],
        [{ text: stepText(s.kind, s) }, ...(s.ref ? [{ text: s.ref, dir: "ltr" as const, size: 7, color: MUTED }] : [])],
        [{ text: id(s.block) }],
      ],
    })),
  );

  // 6 tracking codes.
  w.heading("۶. کدهای پیگیری");
  if (x.codes.length === 0) w.para("کد پیگیری‌ای ثبت نشده است.", { color: MUTED });
  for (const c of x.codes) {
    w.kv([[c.label || "کد پیگیری", c.code, "ltr"]]);
    w.y -= 4;
    w.check(c.check, c.check === "ok" ? "اثر رمزی این کد در قرارداد به‌عنوان «به‌کاررفته» ثبت شده است" : checkText(c.check));
    w.y += 4;
  }

  // 7 images.
  w.heading("۷. تصویرها (رسیدها و شواهد)", x.images.length ? 200 : 20);
  if (x.images.length === 0) w.para("تصویری ثبت نشده است.", { color: MUTED });
  let nReceipt = 0;
  let nEvidence = 0;
  const attachments: { name: string; bytes: Buffer; mime: string; desc: string }[] = [];
  for (const img of x.images) {
    const name = img.kind === "receipt" ? `receipt-${++nReceipt}.${extOf(img.mime)}` : `evidence-${++nEvidence}.${extOf(img.mime)}`;
    // Title, image, fingerprint and check stay together on one page.
    let ih = 0;
    let iw = 0;
    let im: PdfImage | undefined;
    const canDraw = drawable(img.mime, img.bytes);
    if (canDraw) {
      try {
        im = (doc as unknown as { openImage(b: Buffer): PdfImage }).openImage(img.bytes!);
        im.embed(doc); // decodes the pixels of some PNGs
        const scale = Math.min(240 / im.width, 170 / im.height, 2);
        iw = im.width * scale;
        ih = im.height * scale;
      } catch {
        // pdfkit opens the picture's object before it decodes; left open, the document would never end.
        im?.obj?.end();
      }
    }
    w.ensure(ih + 110);
    w.para(`${img.kind === "receipt" ? "رسید پرداخت" : "شاهد"} — ${actor(img.by)}، ${faDate(img.at)}`, { bold: true, size: 10, gap: 0 });
    w.para(`پیوست: ${name}`, { size: 8.5, color: MUTED, gap: 2 });
    if (canDraw && ih > 0) {
      try {
        doc.image(im as never, w.right - iw, w.y, { width: iw, height: ih });
        doc.rect(w.right - iw, w.y, iw, ih).lineWidth(0.4).strokeColor(RULE).stroke();
        w.y += ih + 6;
      } catch {
        w.para("این تصویر را نمی‌توان در صفحه نشان داد؛ فایل اصلی در پیوست است.", { size: 9, color: MUTED });
      }
    } else if (canDraw) w.para("این تصویر را نمی‌توان در صفحه نشان داد؛ فایل اصلی در پیوست است.", { size: 9, color: MUTED });
    else if (img.bytes) w.para("این تصویر در پیوست است (قالب آن در صفحه نشان داده نمی‌شود).", { size: 9, color: MUTED });
    w.fingerprint("اثر (keccak256)", img.hash);
    w.check(img.check, checkText(img.check, img.check === "ok" ? img.onChain?.block : undefined));
    w.y += 8;
    if (img.bytes) attachments.push({ name, bytes: img.bytes, mime: img.mime, desc: img.kind === "receipt" ? "رسید پرداخت" : "شاهد" });
  }

  // 8 notes.
  w.heading("۸. نوشته‌ها");
  if (x.notes.length === 0) w.para("نوشته‌ای ثبت نشده است.", { color: MUTED });
  for (const n of x.notes) {
    w.para(`${actor(n.by)}، ${faDate(n.at)}`, { bold: true, size: 10, gap: 0 });
    w.para(n.text, { size: 10, dir: autoDir(n.text) });
    w.fingerprint("اثر (keccak256)", n.hash);
    w.check(n.check, checkText(n.check, n.check === "ok" ? n.onChain?.block : undefined));
    w.y += 6;
  }

  // 9 the judge's written reason.
  w.heading("۹. دلیل نوشته‌شده‌ی داور");
  if (!x.decision) w.para("هنوز داوری تصمیم نگرفته است.", { color: MUTED });
  else {
    w.para(actor(x.decision.judge), { bold: true, size: 10, gap: 0 });
    if (!x.decision.hash) w.para("داور دلیلی در قرارداد ثبت نکرد.", { size: 10, color: MUTED });
    else {
      w.para(x.decision.text ?? "متن دلیل در دسترس نیست.", { size: 10, color: x.decision.text ? INK : MUTED, dir: autoDir(x.decision.text ?? "") });
      w.fingerprint("اثر (keccak256)", x.decision.hash);
      w.check(x.decision.check, x.decision.check === "ok" ? "این متن همان است که داور هنگام تصمیم در قرارداد ثبت کرد" : checkText(x.decision.check));
    }
  }

  // 10 the escrow records.
  w.heading("۱۰. سوابق قرارداد امانت");
  w.kv([
    ["نشانی قرارداد", x.escrow.address, "ltr"],
    ["شبکه (chain id)", id(x.escrow.chainId)],
    ["شماره‌ی معامله", id(x.escrow.dealId)],
    ["شماره‌ی بخش", `${num(x.escrow.partId + 1)} (در قرارداد: ${num(x.escrow.partId)})`],
    ["تعداد بخش‌ها", num(x.escrow.parts)],
  ]);
  w.para(
    "چگونه بررسی کنیم: اثر هر فایل keccak256 آن است. فایل‌های اصلی پیوست همین PDF هستند و سوابق به شکل records.json هم پیوست شده است. هر کس می‌تواند اثر هر پیوست را خودش حساب کند و با رویدادهای همین معامله در قرارداد بالا مقایسه کند. قرارداد هرگز نام، شماره‌ی کارت یا مانده‌ی تومان را نگه نمی‌دارد؛ فقط مبلغ‌ها، زمان‌ها و اثر شواهد را.",
    { size: 9.5 },
  );
  w.para(
    "اگر داور دوم هم در مهلت تصمیم نگیرد، رسیدگی با مراجع قانونی است. نگه‌دارنده‌ی دوویزیر در این معامله تصمیم نمی‌گیرد. حواله در قرارداد امانت می‌ماند تا هر دو طرف یک تقسیم را امضا کنند یا یکی از دو طرف کوتاه بیاید. هر کس از تصمیم داور ناراضی باشد می‌تواند این پرونده را به دادگاه ببرد.",
    { size: 9.5 },
  );

  // Attachments.
  doc.file(Buffer.from(JSON.stringify(x.records, null, 2), "utf8"), { name: "records.json", type: "application/json", description: "Escrow records" } as never);
  for (const a of attachments) doc.file(a.bytes, { name: a.name, type: a.mime, description: a.desc } as never);

  // Footer: page numbers.
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // drawing in the margin must not add a page
    w.font(false, 8.5);
    doc.fillColor(MUTED);
    const y = doc.page.height - 38;
    doc.moveTo(w.left, y - 6).lineTo(w.right, y - 6).lineWidth(0.4).strokeColor(RULE).stroke();
    w.drawLine(`صفحه‌ی ${num(i + 1)} از ${num(range.count)}`, w.left, w.right, y, "rtl", "left");
    w.drawLine(`پرونده‌ی شواهد — معامله‌ی ${id(x.escrow.dealId)}، بخش ${num(x.escrow.partId + 1)}`, w.left, w.right, y, "rtl", "right");
    doc.page.margins.bottom = bottom;
  }
  doc.end();
  return done;
}

// ------------------------------------------------------------------ reading attachments back

/**
 * The files embedded in a PDF that pdfkit wrote: every /Filespec's name and
 * its /EmbeddedFile stream, inflated. Dependency-free (the e2e copies it).
 */
export function extractEmbeddedFiles(pdf: Buffer): { name: string; bytes: Buffer }[] {
  const s = pdf.toString("latin1");
  const objStart = new Map<string, number>();
  const re = /(\d+) (\d+) obj\b/g;
  for (let m: RegExpExecArray | null; (m = re.exec(s)); ) objStart.set(`${m[1]} ${m[2]}`, m.index + m[0].length);
  const unescape = (t: string) =>
    t.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, c: string) =>
      /^[0-7]/.test(c) ? String.fromCharCode(parseInt(c, 8)) : ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" } as Record<string, string>)[c] ?? c,
    );
  const nameOf = (dict: string): string | null => {
    const lit = /\/(?:UF|F)\s*\(((?:\\.|[^\\)])*)\)/.exec(dict);
    if (lit) {
      const raw = unescape(lit[1]!);
      // UTF-16BE with BOM
      if (raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) return Buffer.from(raw.slice(2), "latin1").swap16().toString("utf16le");
      return Buffer.from(raw, "latin1").toString("utf8");
    }
    const hex = /\/(?:UF|F)\s*<([0-9A-Fa-f\s]*)>/.exec(dict);
    if (hex) {
      const b = Buffer.from(hex[1]!.replace(/\s+/g, ""), "hex");
      return b[0] === 0xfe && b[1] === 0xff ? Buffer.from(b.subarray(2)).swap16().toString("utf16le") : b.toString("utf8");
    }
    return null;
  };
  const out: { name: string; bytes: Buffer }[] = [];
  for (const [, start] of objStart) {
    const end = s.indexOf("endobj", start);
    const body = s.slice(start, end);
    if (!/\/Type\s*\/Filespec/.test(body)) continue;
    const ef = /\/EF\s*<<\s*\/F\s+(\d+) (\d+) R/.exec(body);
    const name = nameOf(body);
    if (!ef || name === null) continue;
    const at = objStart.get(`${ef[1]} ${ef[2]}`);
    if (at === undefined) continue;
    const sIdx = s.indexOf("stream", at);
    const dict = s.slice(at, sIdx);
    let dataStart = sIdx + "stream".length;
    if (s[dataStart] === "\r") dataStart++;
    if (s[dataStart] === "\n") dataStart++;
    const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    let raw: Buffer;
    if (len) raw = pdf.subarray(dataStart, dataStart + Number(len[1]));
    else {
      const e = s.indexOf("endstream", dataStart);
      raw = pdf.subarray(dataStart, e).subarray(0);
      while (raw.length && (raw[raw.length - 1] === 0x0a || raw[raw.length - 1] === 0x0d)) raw = raw.subarray(0, raw.length - 1);
    }
    out.push({ name, bytes: /\/Filter\s*\/FlateDecode/.test(dict) ? inflateSync(raw) : Buffer.from(raw) });
  }
  return out;
}
