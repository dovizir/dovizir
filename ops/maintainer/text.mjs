// text.mjs — plain-text tools for pages in Persian, Arabic, Kurdish, Turkish and
// English. The pages are untrusted: no HTML is ever kept, and nothing here
// takes more than linear time on a page made to be slow.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", zwnj: "\u200c" };
const entity = (s) => s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (all, dec, hex, name) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? all;
  const n = dec ? Number(dec) : parseInt(hex, 16);
  return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : " ";
});

/** Visible text of a page; scripts, styles, comments and tags removed. */
export function htmlToText(html) {
  const out = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) { out.push(html.slice(at)); break; }
    out.push(html.slice(at, open));
    if (!/[a-z/!?]/i.test(html[open + 1] ?? "")) { out.push("<"); at = open + 1; continue; }
    let close;
    if (html.startsWith("<!--", open)) {
      close = html.indexOf("-->", open + 4);
      if (close >= 0) close += 2;
    } else {
      const skip = /^<(script|style|noscript|template|svg)\b/i.exec(html.slice(open, open + 12))?.[1];
      if (skip) {
        const end = new RegExp(`</${skip}`, "gi");
        end.lastIndex = open;
        const m = end.exec(html);
        close = m ? html.indexOf(">", m.index) : -1;
      } else close = html.indexOf(">", open);
    }
    if (close < 0) break; // never closed: the rest is not text
    const tag = /^<\/?([a-z0-9]+)/i.exec(html.slice(open, open + 12))?.[1]?.toLowerCase();
    out.push(["b", "i", "em", "strong", "span", "a", "u", "font"].includes(tag) ? "" : " ");
    at = close + 1;
  }
  return entity(out.join("")).replace(/\s+/g, " ").trim();
}

/** href values, entities decoded, at most `max`. */
export function links(html, max = 500) {
  const out = [];
  for (const m of html.matchAll(/\shref\s*=\s*(?:"([^"]{1,1000})"|'([^']{1,1000})')/gi)) {
    out.push(entity(m[1] ?? m[2]).trim());
    if (out.length >= max) break;
  }
  return out;
}

/** One spelling: ASCII digits, Persian letters, no vowel marks, lower case, half-spaces as spaces. */
export function normalise(s) {
  return String(s)
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x6f0))
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660))
    .replace(/[يىې]/g, "ی").replace(/ك/g, "ک").replace(/[أإٱ]/g, "ا").replace(/ة/g, "ه")
    .replace(/[\u064b-\u065f\u0670\u0640]/g, "")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ").trim();
}

/** Safe to store and show: no control or direction characters, at most 500. */
export function clean(s, max = 500) {
  const t = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim().toWellFormed();
  return t.length <= max ? t : `${t.slice(0, max - 1).toWellFormed()}…`;
}

// ---------------------------------------------------------------- prices
// Matched on normalise()d text. \b does not know Persian letters, hence the lookarounds.
const word = (list) => `(?<![\\p{L}\\p{N}])(?:${list})(?![\\p{L}\\p{N}])`;
const CURRENCY = "دلار|دالر|یورو|یوروی|درهم|پوند|لیر|لیره|تتر|دینار|فرانک|کلدار|روپیه|دولار|dollars?|usd|usdt|tether|euros?|eur|gbp|pound|aed|dirham|lira|iqd|afn";
const UNIT = "تومان|تومن|ریال|افغانی|دینار|tomans?|irr|irt|rials?|afn|iqd|tl";
const TRADE = "قیمت|نرخ|خرید|فروش|میخریم|میفروشیم|حواله|سعر|اسعار|شراء|بیع|نرخ نامه|buy|sell|rates?|price|alış|satış|kur";
const currencyRe = () => new RegExp(word(CURRENCY), "gu");
const unitRe = new RegExp(word(UNIT), "u");
const tradeRe = new RegExp(word(TRADE), "u");
// 120,500 · 120٬500 · 120،500 · 120.500 · 120500 · 1.0845 · "120 هزار" · "صد و بیست هزار"
const NUMBER = /(?<![\d+.,/-])(?:\d{1,3}(?:[,٬،.]\d{3})+|\d{4,9}|\d{1,3}[.٫/]\d{2,5}|\d{1,3}(?:[.٫/]\d{1,3})? (?=هزار|میلیون|الف|ملیون))(?![\d-])/gu;
const SPELLED = /(?<!\p{L})(?:(?:یک|دو|سه|چهار|پنج|شش|هفت|هشت|نه|ده|یازده|دوازده|سیزده|چهارده|پانزده|شانزده|هفده|هجده|نوزده|بیست|سی|چهل|پنجاه|شصت|هفتاد|هشتاد|نود|صد|یکصد|دویست|سیصد|چهارصد|پانصد|ششصد|هفتصد|هشتصد|نهصد)(?: و | )){1,5}هزار(?!\p{L})/gu;
const isYear = (n) => /^(1[34]\d\d|19\d\d|20\d\d)$/.test(n);

/**
 * An exchange rate is a currency's name followed closely by a number. Alone that
 * could be the price of goods, so the page must also name a local money (toman,
 * rial…), or price two currencies, or say buy / sell / rate about a currency
 * written in Persian or Arabic. "5,000 dollars" is an amount, not a rate. Years
 * and phone-like numbers do not count.
 * @returns up to `max` short excerpts.
 */
export function findPrices(text, max = 3) {
  const t = normalise(text);
  const out = [];
  const kinds = new Set();
  let after = 0;
  let looked = 0;
  for (const m of t.matchAll(currencyRe())) {
    if (++looked > 1_000) break; // a page that only repeats "dollar" must not keep us busy
    if (m.index < after) continue;
    const from = m.index + m[0].length;
    const near = t.slice(from, from + 60);
    const before = t.slice(Math.max(0, m.index - 30), m.index);
    const hit = (s) => [...s.matchAll(NUMBER)].find((n) => !isYear(n[0].trim()) && !/^0\d{3,}/.test(n[0])) ?? [...s.matchAll(SPELLED)][0];
    const right = hit(near);
    const left = right ? null : hit(before);
    if (!right && !left) continue;
    const start = left ? m.index - before.length + left.index : m.index;
    const end = right ? from + right.index + right[0].length : from;
    if (left && !unitRe.test(t.slice(start, end))) continue;
    kinds.add(m[0]);
    if (out.length < max) out.push(t.slice(start, Math.min(t.length, end + 12)).trim());
    after = end;
    if (out.length >= max && kinds.size >= 2) break;
  }
  const rates = kinds.size >= 2 || unitRe.test(t) || (tradeRe.test(t) && [...kinds].some((k) => /\p{Script=Arabic}/u.test(k)));
  return rates ? out : [];
}

// ---------------------------------------------------------------- phone
const GAP = "[\\s().\\-\\u2010-\\u2015]{0,3}";
const spaced = (digits) => [...digits].join(GAP);

/**
 * Finds the given number however it is written: +98 21…, 0098 21…, 021…,
 * Persian digits, spaces and dashes. Null if it is not there.
 */
export function findPhone(text, given) {
  const t = normalise(text);
  const g = normalise(given).replace(/[^\d+]/g, "").replace(/^00/, "+");
  const digits = g.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return null;
  const forms = [];
  if (g.startsWith("0")) {
    forms.push(spaced(digits), `(?:\\+|00)${GAP}\\d{1,3}${GAP}0?${GAP}${spaced(digits.slice(1))}`);
  } else {
    forms.push(`(?:\\+|00)?${GAP}${spaced(digits)}`);
    if (!g.startsWith("+")) forms.push(`0${GAP}${spaced(digits)}`);
    // The country code has 1 to 3 digits; at home it is replaced by 0.
    for (const cc of [1, 2, 3]) {
      const home = digits.slice(cc);
      if (home.length < 7) continue;
      forms.push(`0${GAP}${spaced(home)}`, `(?:\\+|00)?${GAP}${spaced(digits.slice(0, cc))}${GAP}0${GAP}${spaced(home)}`);
    }
  }
  const m = new RegExp(`(?<![\\d+])(?:${forms.join("|")})(?!\\d)`, "u").exec(t);
  return m ? m[0].trim() : null;
}

/** Numbers the page itself offers to call. */
export const phoneLinks = (hrefs) =>
  [...new Set(hrefs.map((h) => /^(?:tel:|https:\/\/wa\.me\/)([+\d%() .\-۰-۹٠-٩]{7,30})/i.exec(h)?.[1]).filter(Boolean).map((p) => normalise(p.replace(/%20/g, " "))))].slice(0, 5);

// ---------------------------------------------------------------- address
// Words nearly every address has: finding them proves nothing.
const COMMON = new Set("خیابان خ کوچه ک پلاک پ طبقه ط واحد میدان بلوار نبش جنب روبروی روبه رو پاساژ ساختمان مرکز تجاری شماره نرسیده به بین تقاطع از در و استان شهر آدرس نشانی ادرس شارع بنایه street st road rd avenue ave no number floor unit building block the of and near cad caddesi sk sokak kat".split(" ").map(normalise));
export const words = (s) => normalise(s).match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Looks for the telling words of the given address close together (40 words).
 * @returns {{of: number, found: number, excerpt: string}} the best place.
 */
export function findAddress(text, given) {
  const want = new Set(words(given).filter((w) => !COMMON.has(w)));
  const page = words(text);
  const WINDOW = 40;
  const seen = new Map();
  let best = { of: want.size, found: 0, excerpt: "" };
  for (let i = 0; i < page.length; i++) {
    if (want.has(page[i])) seen.set(page[i], (seen.get(page[i]) ?? 0) + 1);
    const gone = page[i - WINDOW];
    if (want.has(gone)) { const n = seen.get(gone) - 1; if (n) seen.set(gone, n); else seen.delete(gone); }
    if (seen.size > best.found) best = { of: want.size, found: seen.size, excerpt: page.slice(Math.max(0, i - 15), i + 6).join(" ") };
  }
  return best;
}
