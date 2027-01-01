/**
 * Guard: IRR reaches people only as toman, and only through lib/fiat-amount.ts.
 * A second conversion (or a forgotten one) is a factor-of-10 money error.
 * One named exception (BANK_APP_RIAL): the rial a customer types in a bank app.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const INDEXER = join(SRC, "../../../services/indexer/src");
const HELPER = "lib/fiat-amount.ts";

/**
 * The only place rial is shown (founder's decision, 2027-01-01): a customer
 * about to pay a large order's part from a bank app, which takes rial. One
 * message, one helper, one line of one component. Do not add a second.
 */
const BANK_APP_RIAL = {
  message: ".toman.large.bankAppRial",
  file: "components/toman/order-part.tsx",
  line: '{t("bankAppRial", { n: bankAppRial(to.data.toman, locale) ?? "—" })}',
};

function walk(dir: string, match: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p, match) : match.test(e.name) ? [p] : [];
  });
}

/** Source without comments: those may say "rial", a user never reads them. */
const code = (path: string) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");

/** "rial" in any of our scripts; "serial" and Pashto «بریالۍ» (successful) are other words. */
function saysRial(text: string): boolean {
  const t = text.replace(/serial\w*|سریال|سریاڵ|بریال/gi, "");
  return /(?<![a-z])rials?(?![a-z])|riyal|ریال|ريال|ڕیال|ڕیاڵ/i.test(t);
}

const sources = walk(SRC, /\.(ts|tsx|mjs)$/)
  .filter((p) => !/\.test\./.test(p))
  .map((p) => ({ name: relative(SRC, p), text: code(p) }));

describe("IRR is shown as toman", () => {
  it("no message in any locale says rial, or labels an amount IRR", () => {
    const bad: string[] = [];
    const visit = (file: string, key: string, v: unknown) => {
      if (typeof v === "string") {
        if (key !== BANK_APP_RIAL.message && (saysRial(v) || /\bIRR\b/.test(v))) bad.push(`${file} ${key}`);
      } else for (const [k, x] of Object.entries(v as object)) visit(file, `${key}.${k}`, x);
    };
    for (const p of walk(join(SRC, "messages"), /\.json$/)) visit(relative(SRC, p), "", JSON.parse(readFileSync(p, "utf8")));
    expect(bad).toEqual([]);
  });

  it("no string in the app or the indexer says rial", () => {
    const all = [...sources, ...walk(INDEXER, /\.ts$/).map((p) => ({ name: `indexer/${relative(INDEXER, p)}`, text: code(p) }))];
    const bad = all.filter((s) => s.name !== HELPER).flatMap(({ name, text }) =>
      [...text.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|>[^<>{}\n]+</g)]
        .filter((m) => saysRial(m[0]))
        .map((m) => `${name}: ${m[0]}`),
    );
    expect(bad).toEqual([]);
  });

  it("the bank-app rial is used once, only where a customer pays", () => {
    const uses = sources
      .filter((s) => s.name !== HELPER)
      .flatMap((s) => s.text.split("\n").filter((l) => /bankAppRial/.test(l) && !/^import /.test(l)).map((l) => `${s.name}: ${l.trim()}`));
    expect(uses).toEqual([`${BANK_APP_RIAL.file}: ${BANK_APP_RIAL.line}`]);
    // Inside PayPart, behind the check that the payer is a customer buying (a representative pays when it sells).
    const text = sources.find((s) => s.name === BANK_APP_RIAL.file)!.text;
    const payPart = text.slice(text.indexOf("export function PayPart("), text.indexOf("export function ConfirmPart("));
    expect(payPart).toMatch(/\{o\.direction === "buy" \? \(\s*<p [^>]*data-testid="part-pay-bank-amount">\s*\{t\("bankAppRial"/);
  });

  it("only the helper formats a fiat amount or a rate", () => {
    const money = "(fiatAmount|buyRate|sellRate|fiatNet|suggested)";
    const rules = [
      // rendered bare: {o.fiatAmount}, ${r.buyRate}
      new RegExp(`(?<!=)(\\$\\{|\\{)\\s*[\\w.?!]*\\b${money}\\s*\\}(?!\\s*(from|=))`),
      // formatted by hand
      new RegExp(`(formatLocaleNumber|toLocaleString|NumberFormat|formatFiat)\\b[^\\n]*\\b${money}\\b`),
      /\bformatFiat\b(?!Amount)/,
    ];
    // `{ sellRate }` as an object shorthand or a prop value is not rendering.
    const allowed = new Set(["lib/hooks/use-ramp-sign.ts", "lib/ramp.ts", "lib/ramp-auth.ts", "lib/p2p.ts"]);
    const bad = sources
      .filter((s) => s.name !== HELPER && !allowed.has(s.name))
      .flatMap((s) =>
        s.text
          .split("\n")
          .filter((line) => rules.some((r) => r.test(line)))
          .map((line) => `${s.name}: ${line.trim()}`),
      );
    expect(bad).toEqual([]);
  });

  it("only the helper converts between rial and toman", () => {
    const bad = sources
      .filter((s) => s.name !== HELPER && /fiat|toman|IRR|buyRate|sellRate/i.test(s.text))
      .flatMap((s) =>
        s.text
          .split("\n")
          // ×10 / ÷10 (not 10_000 bps, not 10n ** 18n, not Tailwind's "/10")
          .filter((line) => /(\s[*/]\s*10n?(?![\w.]|\s*\*\*))|RIALS?_PER|TOMAN_(?!ESCROW_ADDRESS|KIND_|POS_RISKS_VERSION)/.test(line))
          .map((line) => `${s.name}: ${line.trim()}`),
      );
    expect(bad).toEqual([]);
  });

  it("the brand is spelled «دویزیر», never «دوویزیر»", () => {
    const bad = walk(join(SRC, "messages"), /\.json$/)
      .filter((p) => readFileSync(p, "utf8").includes("دوویزیر"))
      .map((p) => relative(SRC, p));
    expect([...bad, ...sources.filter((s) => s.text.includes("دوویزیر")).map((s) => s.name)]).toEqual([]);
  });

  it("the guard can see a violation", () => {
    expect(saysRial("≈ {amount} rials")).toBe(true);
    expect(saysRial("النقد بالريال")).toBe(true);
    expect(saysRial("Note serial / سریال / بریالۍ")).toBe(false);
  });
});
