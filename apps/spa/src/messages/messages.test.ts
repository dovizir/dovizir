/**
 * Locale completeness: every shipped locale carries exactly en.json's keys,
 * and no value is silently left in English.
 *
 * A missing or English value does not crash — it just renders English to a
 * user who may not read it, the worst kind of bug in a product built around
 * serving people in their own language. scripts/lint-messages.mjs guards
 * parity and vocabulary; this adds the "still English" check.
 *
 * Namespaces added later (e.g. v1g1, v1g2, v1g3) need no entry here: they are
 * checked like everything else once they exist in en.json.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLocale, placeholderMismatches } from "../../scripts/check-placeholders.mjs";
import { parseBody } from "../lib/v1help/markup";

const LOCALES = ["fa", "fa-AF", "ar", "tr", "ur", "ckb", "ps"] as const;

type Tree = { [k: string]: string | Tree };

function load(locale: string): Tree {
  return JSON.parse(readFileSync(join(__dirname, `${locale}.json`), "utf8"));
}

function flatten(obj: Tree, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") for (const [kk, vv] of flatten(v, key)) out.set(kk, vv);
    else out.set(key, v);
  }
  return out;
}

/** Keys whose value is legitimately identical to English in every locale. */
const SAME_AS_EN_KEYS = new Set([
  "common.appName", // brand
  "common.usdt", // token symbol
  "common.unit", // token symbol
  "common.amountPlaceholder", // "0.00" — locales may or may not localise digits
  "notes.demo.tx", // technical abbreviation in a dev-only demo
]);

/** Per-locale exceptions: the English word is also the native word. */
const SAME_AS_EN_BY_LOCALE: Record<string, Set<string>> = {
  tr: new Set(["ramp.cashIn.pickSarraf", "v1g3.colName", "v1g3.logo", "v1ops.colSarraf", "shopping.by.sarraf", "toman.buy.sarraf", "toman.large.sarraf"]), // "Sarraf" and "Logo" are Turkish words
};

/** Brand/technical tokens that never translate; a value made only of these,
 *  placeholders, digits, URLs and punctuation may equal English anywhere. */
const TOKENS = /\b(Dovizir|USDT|USDC|CELO|Celo|QR|JSON|0x[0-9a-fA-F]*|ETH)\b/g;

function onlyTokens(value: string): boolean {
  const rest = value
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\{[^}]*\}/g, "")
    .replace(TOKENS, "");
  return !/\p{L}/u.test(rest);
}

const en = flatten(load("en"));
const enMap = loadLocale("en");

describe("message catalogues", () => {
  it("en.json is non-trivial", () => {
    expect(en.size).toBeGreaterThan(100);
  });

  for (const locale of LOCALES) {
    describe(locale, () => {
      const msgs = flatten(load(locale));

      it("has every key of en.json", () => {
        const missing = [...en.keys()].filter((k) => !msgs.has(k));
        expect(missing).toEqual([]);
      });

      it("has no keys that en.json lacks", () => {
        const extra = [...msgs.keys()].filter((k) => !en.has(k));
        expect(extra).toEqual([]);
      });

      it("has no value left in English", () => {
        const allowed = SAME_AS_EN_BY_LOCALE[locale] ?? new Set<string>();
        const untranslated = [...en]
          .filter(([k, v]) => msgs.get(k) === v)
          .filter(([k, v]) => !SAME_AS_EN_KEYS.has(k) && !allowed.has(k) && !onlyTokens(v))
          .map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
        expect(untranslated).toEqual([]);
      });

      it("has ICU placeholder parity with en (scripts/check-placeholders.mjs)", () => {
        const problems = placeholderMismatches(enMap, loadLocale(locale)).map(
          ({ key, problem }) => `${key}: ${problem}`,
        );
        expect(problems).toEqual([]);
      });

      it("help articles keep the English shape (paragraphs, lists, bold) — lib/v1help/markup.ts", () => {
        const shape = (s: string) =>
          parseBody(s)
            .map((b) => (b.kind === "p" ? `p${b.parts.filter((x) => x.bold).length}` : `${b.kind}${b.items.length}`))
            .join(" ");
        const broken = [...en]
          .filter(([k]) => /^v1help\.(desk|customer)\.[^.]+\.body$/.test(k))
          .filter(([k, v]) => !msgs.has(k) || shape(msgs.get(k)!) !== shape(v))
          .map(([k, v]) => `${k}: ${shape(v)} ≠ ${shape(msgs.get(k) ?? "")}`);
        expect(broken).toEqual([]);
      });

      it("keeps every {placeholder} of the English value", () => {
        // ICU argument names: `{name}` or `{name, plural|select, …}` (not branch text).
        const ph = (s: string) =>
          [...new Set([...s.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)].map((m) => m[1]))].sort().join(",");
        const broken = [...en]
          .filter(([k, v]) => msgs.has(k) && ph(msgs.get(k)!) !== ph(v))
          .map(([k]) => k);
        expect(broken).toEqual([]);
      });
    });
  }
});
