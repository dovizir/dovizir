// The privacy rule: members and shops never see a CELO address or transaction
// data. This guard reads every string and every screen they can reach; the
// browser e2e (ops/qa/e2e-browser.mjs, privacySweep) checks the rendered pages.
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCALES = ["en", "tr", "ar", "fa", "ur", "fa-AF", "ckb", "ps"];
/** Namespaces only a sarraf or the maintainer reads. */
const DESK_NAMESPACES = ["desk", "deskRamp", "v1d", "v1g2", "v1g3", "v1ops", "v1ui", "v1help.desk"];
/**
 * Where an address may appear in a member's screens, and why:
 *  - v1c-own-address: the closed "Advanced" box on Security (add a phone,
 *    recovery), the only place a member can read their own.
 *  - connect-button: only with showAddress, which the member layout never sets.
 */
const ALLOWED = ["components/v1c-own-address.tsx", "components/connect-button.tsx"];

function strings(o: unknown, path: string, out: [string, string][] = []): [string, string][] {
  if (typeof o === "string") out.push([path, o]);
  else if (o && typeof o === "object")
    for (const [k, v] of Object.entries(o)) strings(v, path ? `${path}.${k}` : k, out);
  return out;
}

/** Every source file a member-facing route can render, by following imports. */
function memberFiles(): string[] {
  const router = readFileSync(join(SRC, "router.tsx"), "utf8");
  const entries = [...router.matchAll(/import\("\.\/(routes\/(?:consumer|welcome|help)[^"]*)"\)/g)].map((m) => m[1]);
  const seen = new Set<string>();
  const find = (from: string, spec: string) => {
    const base = spec.startsWith("@/") ? join(SRC, spec.slice(2)) : spec.startsWith(".") ? resolve(dirname(from), spec) : null;
    if (!base) return null;
    return [".tsx", ".ts", "/page.tsx", "/index.ts", ""].map((e) => base + e).find((f) => existsSync(f) && /\.tsx?$/.test(f)) ?? null;
  };
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from|import\()\s*"([^"]+)"/g)) {
      const next = find(file, m[1]);
      if (next) visit(next);
    }
  };
  visit(join(SRC, "routes/consumer/layout.tsx"));
  for (const e of entries) visit(find(join(SRC, "router.tsx"), `./${e}`)!);
  return [...seen].map((f) => relative(SRC, f)).filter((f) => !f.startsWith("routes/desk") && !f.startsWith("components/desk"));
}

describe("no member-facing string contains an address", () => {
  it.each(LOCALES)("%s", (locale) => {
    const all = strings(JSON.parse(readFileSync(join(SRC, "messages", `${locale}.json`), "utf8")), "");
    const bad = all.filter(
      ([key, text]) => !DESK_NAMESPACES.some((n) => key === n || key.startsWith(`${n}.`)) && /0x(?:[0-9a-fA-F]|…|\.\.)/.test(text),
    );
    expect(bad).toEqual([]);
  });
});

describe("no member-facing screen renders an address or a transaction hash", () => {
  const files = memberFiles().filter((f) => f.endsWith(".tsx") && !ALLOWED.includes(f));

  it("covers the member screens", () => {
    for (const f of ["routes/consumer/page.tsx", "routes/welcome/page.tsx", "components/v1h-confirm-payment.tsx", "routes/consumer/toman/buy.tsx"])
      expect(files, f).toContain(f);
  });

  const RULES: [string, RegExp][] = [
    ["shortens an address", /\.slice\(0, ?(?:6|10|12)\)\}…|\bshort(?:Addr|Address|Hex)?\(/],
    ["prints an address or hash", />\s*\{\s*(?:[\w.?]*\.)?(?:address|account|wallet|counterparty|txHash|hash|sarraf|sponsor|customer|shop)\s*\}\s*</],
    ["puts an address in a QR code", /<QrCode value=\{(?:address|account|[\w.]+\.address)\}/],
    ["shows a 0x placeholder", /placeholder=["'{`][^"'`}]*0x(?![^\n]*linkAddr)/],
    ["shows a raw error", /\{\s*(?:e|err|error)\.message\s*\}/],
  ];

  it.each(RULES)("no screen %s", (_name, rule) => {
    const bad = files.flatMap((f) => {
      const src = readFileSync(join(SRC, f), "utf8");
      const hit = src.match(rule);
      return hit ? [`${f}: ${hit[0]}`] : [];
    });
    expect(bad).toEqual([]);
  });

  it("the member header never turns the address on", () => {
    expect(readFileSync(join(SRC, "routes/consumer/layout.tsx"), "utf8")).not.toContain("showAddress");
  });

  it("the member's dispute screen never draws a judge's address", () => {
    const passers = memberFiles().filter((f) => f !== "components/toman/dispute.tsx" && readFileSync(join(SRC, f), "utf8").includes("judgeAddress"));
    expect(passers).toEqual([]);
  });
});

describe("links never carry an address", () => {
  it("pay, invite and rate links are built from handles, tokens and slugs", () => {
    const card = readFileSync(join(SRC, "components/desk/invite-card.tsx"), "utf8");
    expect(card).toContain("?sarraf=${sarrafSlug(address)}");
    const rates = readFileSync(join(SRC, "routes/consumer/rates/page.tsx"), "utf8");
    expect(rates).not.toMatch(/sarraf=\$\{r\.sarraf\}/);
    const receive = readFileSync(join(SRC, "routes/consumer/receive/page.tsx"), "utf8");
    expect(receive).not.toMatch(/to = [^;]*\baddress\b/);
  });
});
