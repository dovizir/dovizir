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
