/**
 * THE fiat display/input boundary. Every amount of local currency a person
 * reads or types goes through here.
 *
 * Iranians count in toman (1 toman = 10 rials). Everything stored, signed, sent
 * to the API or written on-chain stays in rial (ISO `IRR`); only this module
 * converts, in both directions. Do not multiply or divide by 10 anywhere else
 * (lib/fiat-amount.guard.test.ts enforces it). One exception shows rial:
 * `bankAppRial` below. Other currencies pass through.
 *
 * "stored" = the value as signed/stored (rial for IRR).
 * "typed"  = what a person types or reads (toman for IRR).
 */
import { toAsciiDigits } from "./ascii-digits";

const RIALS_PER_TOMAN = 10n;

const TOMAN: Record<string, string> = {
  en: "Toman",
  tr: "Toman",
  fa: "تومان",
  "fa-AF": "تومان",
  ar: "تومان",
  ur: "تومان",
  ps: "تومان",
  ckb: "تمەن",
};

/** Thousands grouping a person may type or paste: space, comma, Arabic separators. */
const GROUPING = /[\s,٬،]/g;

/** The unit a person sees next to an amount of `fiat`: "Toman" for IRR, else the code. */
export function fiatUnit(fiat: string, locale: string): string {
  return fiat === "IRR" ? (TOMAN[locale] ?? TOMAN.en!) : fiat;
}

/** Stored decimal → [whole, fraction digits] in toman, exactly (no floats). */
function toToman(stored: string): [bigint, string] | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(stored);
  if (!m) return null;
  const rial = BigInt(m[1]!);
  const frac = `${rial % RIALS_PER_TOMAN}${m[2] ?? ""}`.replace(/0+$/, "");
  return [rial / RIALS_PER_TOMAN, frac];
}

/** A computed figure may be fractional; a stored one is taken digit for digit. */
function storedString(stored: string | number | bigint): string {
  return typeof stored === "number" ? String(Math.round(stored)) : String(stored);
}

/** Toman in the locale's own digits and grouping, fraction kept exactly. */
function tomanNumber(whole: bigint, frac: string, locale: string): string {
  const nf = new Intl.NumberFormat([locale, "en-US"], { maximumFractionDigits: 0 });
  if (!frac) return nf.format(whole);
  const point =
    new Intl.NumberFormat([locale, "en-US"]).formatToParts(1.5).find((p) => p.type === "decimal")?.value ?? ".";
  return nf.format(whole) + point + [...frac].map((d) => nf.format(Number(d))).join("");
}

/**
 * The typed-unit digits for a stored amount, rounded to a whole unit (half up):
 * the pre-fill of an input, and the value behind every "about" figure. "" when
 * the amount is not a number.
 */
export function toTypedAmount(stored: string | number, fiat: string): string {
  if (fiat !== "IRR") {
    const n = Number(stored);
    return Number.isFinite(n) ? String(Math.round(n)) : "";
  }
  const t = toToman(storedString(stored));
  if (!t) return "";
  return String(t[1] && t[1][0]! >= "5" ? t[0] + 1n : t[0]);
}

/**
 * What was typed (whole units, any digit script, optional thousands grouping) →
 * the stored digits to sign. null when it is not a whole positive number: a
 * decimal point is refused rather than dropped, which would multiply by 10.
 */
export function parseFiatInput(typed: string, fiat: string): string | null {
  const digits = toAsciiDigits(typed).replace(GROUPING, "");
  if (!/^\d+$/.test(digits)) return null;
  const n = BigInt(digits);
  if (n === 0n) return null;
  return String(fiat === "IRR" ? n * RIALS_PER_TOMAN : n);
}

/** An input's next value for a keystroke or paste: digits only, or null to refuse it. */
export function fiatKeystroke(next: string): string | null {
  if (next === "") return "";
  const digits = toAsciiDigits(next).replace(GROUPING, "");
  return /^\d+$/.test(digits) ? digits : null;
}

/**
 * A stored amount as a person reads it, ALWAYS with its unit:
 * "102,000 Toman", "۱۰۲٬۰۰۰ تومان", "70 AFN". `approx` rounds to a whole unit.
 */
export function formatFiatAmount(
  stored: string | number | bigint,
  fiat: string,
  locale: string,
  opts: { approx?: boolean } = {},
): string {
  const unit = fiatUnit(fiat, locale);
  if (fiat !== "IRR") {
    const n = Number(stored);
    // A Turkish reader takes "35,000" for thirty-five: their own grouping, 35.000.
    const s = Number.isFinite(n) ? n.toLocaleString(locale === "tr" ? "tr-TR" : "en-US", { maximumFractionDigits: 0 }) : String(stored);
    return `${s} ${unit}`;
  }
  const s = storedString(stored);
  let t = toToman(s);
  if (!t) return `— ${unit}`; // unreadable: never guess a figure
  if (opts.approx) t = [BigInt(toTypedAmount(s, fiat)), ""];
  return `${tomanNumber(t[0], t[1], locale)} ${unit}`;
}

/**
 * The toman API (/toman/*) speaks whole toman, not the stored rial: its figure
 * → the stored digits every formatter above takes. "" when not a whole number.
 */
export function tomanToStored(toman: string | bigint): string {
  const s = String(toman);
  return /^\d+$/.test(s) ? String(BigInt(s) * RIALS_PER_TOMAN) : "";
}

/**
 * THE one place a person reads rial: a customer about to pay a large order's
 * part from an Iranian bank app, which takes rial. Whole toman from the toman
 * API → the rial figure to type there, in the locale's digits (no unit: the
 * message toman.large.bankAppRial carries it). null when it is not a whole number.
 */
export function bankAppRial(toman: string | bigint, locale: string): string | null {
  const rial = tomanToStored(toman);
  return rial ? tomanNumber(BigInt(rial), "", locale) : null;
}

/** What was typed as toman → whole toman for the toman API (null: not a whole positive number). */
export function parseTomanInput(typed: string): string | null {
  const digits = toAsciiDigits(typed).replace(GROUPING, "");
  if (!/^\d+$/.test(digits) || BigInt(digits) === 0n) return null;
  return String(BigInt(digits));
}
