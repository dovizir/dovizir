/**
 * Guards for right-to-left rendering of interpolated values and of Latin text
 * inside RTL catalogues (the UI pass found both by eye; these catch the class).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTranslator } from "use-intl";
import { FSI, PDI, isolateArgs, isolateTree } from "./bidi";
import { messagesFor } from "./messages";
import { locales, rtlLocales } from "./config";

type Tree = { [k: string]: string | Tree };
const flatten = (o: Tree, p = ""): [string, string][] =>
  Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? flatten(v, `${p}${k}.`) : [[`${p}${k}`, v] as [string, string]]));

describe("isolateArgs", () => {
  it("wraps simple arguments", () => {
    expect(isolateArgs("مبلغ {amount} به {to}")).toBe(`مبلغ ${FSI}{amount}${PDI} به ${FSI}{to}${PDI}`);
  });
  it("keeps a range or an amount+unit in ONE isolate", () => {
    expect(isolateArgs("بازه: {min}–{max} {unit} · بیشتر")).toBe(`بازه: ${FSI}{min}–{max} {unit}${PDI} · بیشتر`);
    expect(isolateArgs("{amount} {unit} به {to}")).toBe(`${FSI}{amount} {unit}${PDI} به ${FSI}{to}${PDI}`);
  });
  it("keeps plural syntax and isolates arguments inside its branches", () => {
    const m = "{n, plural, one {# روز برای {who}} other {# روز}}";
    expect(isolateArgs(m)).toBe(`{n, plural, one {# روز برای ${FSI}{who}${PDI}} other {# روز}}`);
  });
  it("leaves ICU-quoted braces alone", () => {
    expect(isolateArgs("a '{literal}' {x}")).toBe(`a '{literal}' ${FSI}{x}${PDI}`);
  });
  it("is a no-op on strings without arguments", () => {
    expect(isolateTree({ a: "سلام", b: { c: "x" } })).toEqual({ a: "سلام", b: { c: "x" } });
  });
});

describe("messagesFor", () => {
  for (const locale of locales) {
    const rtl = rtlLocales.has(locale);
    it(`${locale}: every simple placeholder is ${rtl ? "" : "NOT "}bidi-isolated, and every message still formats`, () => {
      const msgs = messagesFor(locale) as unknown as Tree;
      const raw: string[] = [];
      for (const [k, v] of flatten(msgs)) {
        // every simple {arg} must sit inside an FSI…PDI span
        const bare = [...v.matchAll(/\{\s*[A-Za-z_]\w*\s*\}/g)].filter((m) => {
          const before = v.slice(0, m.index);
          return before.lastIndexOf(FSI) <= before.lastIndexOf(PDI);
        });
        if (rtl && bare.length) raw.push(k);
        if (!rtl && v.includes(FSI)) raw.push(k);
      }
      expect(raw).toEqual([]);
      // Parse every message once: isolation must never break ICU syntax.
      const t = createTranslator({ locale, messages: msgs, onError: (e) => { throw e; } });
      const bad: string[] = [];
      for (const [k, v] of flatten(msgs)) {
        if (!v.includes("{")) continue;
        try {
          const args = Object.fromEntries([...v.matchAll(/\{\s*([A-Za-z_]\w*)/g)].map((m) => [m[1], 1]));
          t(k as never, args as never);
        } catch (e) {
          if (!String(e).includes("FORMATTING_ERROR") || /SYNTAX|INVALID_MESSAGE/.test(String(e))) bad.push(`${k}: ${String(e).slice(0, 80)}`);
        }
      }
      expect(bad).toEqual([]);
    });
  }
});

/**
 * Latin words left inside an RTL catalogue: either a brand/technical token
 * that never translates, or an English leftover the reader may not read.
 */
const LATIN_OK = new Set(
  ("USDT Dovizir dvzkey QR Celo CELO Tron TRX Tether PIN Ledger Trezor IBAN IR IRR AFN TRY USD PKR IQD JSON PNG JPEG WebP PDF KB https Chrome Safari iPhone " +
    "Paymaster EntryPoint FeeTreasury stake KYC x y a-z sara-shop " +
    "plural select selectordinal zero one two few many other").split(" "),
);
/** Keys outside the v1 routes (legacy notes/market/dev demo tooling, dev-only hints). */
const LEGACY = /^(notes|market|deskDisputes|desk\.(indexerOfflineHint|twab|creditRateDormant|yardstickTag))\b/;
/** Flagged for a native speaker in the UI-pass PR; not rewritten here. */
const NEEDS_NATIVE: Record<string, Set<string>> = {
  // "IndicativeRate" (a contract type name) in the desk rates hint: en and fa now say it in words.
  "fa-AF": new Set(["deskRamp.rates.signHint"]),
  ar: new Set(["deskRamp.rates.signHint"]),
  ur: new Set(["deskRamp.rates.signHint"]),
  ps: new Set(["deskRamp.rates.signHint"]),
  ckb: new Set(["deskRamp.nav.rfq", "deskRamp.rfq.title", "v1help.desk.remote.body", "deskRamp.rates.signHint"]),
};

describe("RTL catalogues carry no stray English", () => {
  for (const locale of [...rtlLocales]) {
    it(locale, () => {
      const msgs = JSON.parse(readFileSync(join(__dirname, "..", "messages", `${locale}.json`), "utf8")) as Tree;
      const stray = flatten(msgs)
        .filter(([k]) => !LEGACY.test(k) && !NEEDS_NATIVE[locale]?.has(k))
        .flatMap(([k, v]) => {
          // A tag (<sum>…</sum>) names a component: only what is inside it reaches the reader.
          const text = v.replace(/<\/?[a-z]+>/g, "").replace(/\{\s*\w+\s*,/g, "{").replace(/\{[^{}]*\}/g, "").replace(/https?:\/\/\S+/g, "").replace(/0x[0-9a-fA-F…]+/g, "");
          const words = (text.match(/[A-Za-z][A-Za-z0-9-]*/g) ?? []).filter((w) => !LATIN_OK.has(w));
          return words.length ? [`${k}: ${words.join(" ")}`] : [];
        });
      expect(stray).toEqual([]);
    });
  }
});
