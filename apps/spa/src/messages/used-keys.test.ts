/** Every text a screen asks for by name exists: a missing one shows its key, on a button even in every language. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import en from "./en.json";

const SRC = join(__dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(join(dir, f.name)) : /\.tsx?$/.test(f.name) && !/\.test\./.test(f.name) ? [join(dir, f.name)] : []));
const has = (path: string) => path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en) !== undefined;

it("every text used by name exists", () => {
  const missing: string[] = [];
  let seen = 0;
  for (const file of files(SRC)) {
    const s = readFileSync(file, "utf8");
    const spaces = new Map<string, string[]>();
    for (const [, name, space] of s.matchAll(/const (\w+) = useTranslations\((?:"([\w.]+)")?\)/g)) spaces.set(name, [...(spaces.get(name) ?? []), space ?? ""]);
    for (const [name, all] of spaces)
      for (const [, key] of s.matchAll(new RegExp(`(?<![\\w.])${name}(?:\\.rich)?\\("([\\w.]+)"[,)]`, "g"))) {
        seen++;
        if (!all.some((space) => has(space ? `${space}.${key}` : key))) missing.push(`${file.slice(SRC.length + 1)}: ${all.join("|")}.${key}`);
      }
  }
  expect(seen).toBeGreaterThan(1000);
  expect(missing).toEqual([]);
});
