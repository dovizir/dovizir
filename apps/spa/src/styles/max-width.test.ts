/**
 * Guard: the spacing tokens' t-shirt keys must not silently turn max-w-<key>
 * into a 4–32px width. Tailwind 4 resolves max-w-<key> from --max-width-*,
 * then --spacing-*, then --container-*; globals.css restores the standard
 * widths through --max-width-*. This fails when a spacing key has no
 * --max-width override (e.g. a new --spacing-3xl) while some source file
 * uses max-w-<that key>, or when an override is not a real width.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const tokens = readFileSync(join(__dirname, "tokens.css"), "utf8");
const globals = readFileSync(join(__dirname, "globals.css"), "utf8");

const keys = (css: string, ns: string) =>
  new Map([...css.matchAll(new RegExp(`--${ns}-([a-z0-9]+)\\s*:\\s*([^;]+);`, "g"))].map((m) => [m[1], m[2].trim()]));
const spacing = keys(tokens, "spacing");
const maxWidth = keys(globals, "max-width");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(tsx?|jsx?|mjs)$/.test(f) && !/\.test\./.test(f) ? [p] : [];
  });
}

describe("max-w-<key> vs the spacing tokens", () => {
  it("the spacing scale still uses t-shirt keys (otherwise this guard is moot)", () => {
    expect(spacing.size).toBeGreaterThan(0);
  });

  it("every spacing key has a --max-width override with a rem width", () => {
    for (const [k] of spacing) expect(maxWidth.get(k), `--max-width-${k} missing in globals.css`).toMatch(/^\d+(\.\d+)?rem$/);
  });

  it("no source file uses max-w-<spacing key> without an override", () => {
    const bad: string[] = [];
    for (const f of files(SRC)) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/\bmax-w-([a-z0-9]+)\b(?!-|\[)/g)) {
        if (spacing.has(m[1]) && !maxWidth.has(m[1])) bad.push(`${f.slice(SRC.length + 1)}: max-w-${m[1]} = ${spacing.get(m[1])}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

/** The same clash for the other width utilities (w-sm was 8px, min-w-md 12px):
 * each one's namespace needs an override per spacing key, and the height-like
 * utilities, which have no standard t-shirt widths, must not use a spacing key. */
const OVERRIDDEN = { w: "width", "min-w": "min-width", basis: "flex-basis" } as const;
const FORBIDDEN = ["h", "min-h", "max-h", "size"];

describe("w-/min-w-/basis-<key> vs the spacing tokens", () => {
  for (const [util, ns] of Object.entries(OVERRIDDEN)) {
    it(`every spacing key has a --${ns} override with a rem width (${util}-<key>)`, () => {
      const over = keys(globals, ns);
      for (const [k] of spacing) expect(over.get(k), `--${ns}-${k} missing in globals.css`).toMatch(/^\d+(\.\d+)?rem$/);
    });
  }

  it(`no source file uses ${FORBIDDEN.join("/")}-<spacing key> (it would be 4–32px)`, () => {
    const bad: string[] = [];
    const re = new RegExp(`(?<![\\w-])(${FORBIDDEN.join("|")})-([a-z0-9]+)\\b(?!-|\\[)`, "g");
    for (const f of files(SRC)) {
      for (const m of readFileSync(f, "utf8").matchAll(re)) {
        if (spacing.has(m[2])) bad.push(`${f.slice(SRC.length + 1)}: ${m[1]}-${m[2]} = ${spacing.get(m[2])}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
