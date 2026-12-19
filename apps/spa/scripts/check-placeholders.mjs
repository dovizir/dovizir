#!/usr/bin/env node
/**
 * Placeholder parity — every locale must use exactly the same ICU arguments
 * as en.json, key by key.
 *
 * A translator (human or machine) who renames {amount} to {montant}, drops a
 * {fee}, turns a `plural` into plain text or forgets the `other` branch does
 * not crash anything: the user just sees a raw "{amount}" or a sentence with a
 * hole in it. This walks each message as ICU (arguments, `plural` / `select` /
 * `selectordinal` branches, nested arguments inside branches) and compares:
 *
 *  - the set of `name:type` arguments (type = simple | number | plural | …),
 *  - that every plural/select/selectordinal keeps an `other` branch,
 *  - that braces balance.
 *
 * Plural CATEGORIES legitimately differ (Arabic has zero/two/few/many,
 * Turkish only one/other), so they are not compared.
 *
 * Usage: node scripts/check-placeholders.mjs   (exit 1 on any mismatch)
 * Also imported by src/messages/messages.test.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

export const MESSAGES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "messages");

const BRANCHING = new Set(["plural", "select", "selectordinal"]);

/** Parse an ICU message into its argument signature. Throws on malformed input. */
export function icuSignature(message) {
  const args = new Set();
  const problems = [];
  let i = 0;
  const s = String(message);

  const skipWs = () => {
    while (i < s.length && /\s/.test(s[i])) i++;
  };
  const readWord = () => {
    skipWs();
    const start = i;
    while (i < s.length && /[^\s,{}]/.test(s[i])) i++;
    return s.slice(start, i);
  };

  // Parse literal text + arguments until an unmatched "}" (depth>0) or end.
  function parseText(depth) {
    while (i < s.length) {
      const c = s[i];
      if (c === "'" && (s[i + 1] === "{" || s[i + 1] === "}" || s[i + 1] === "'")) {
        // ICU quoting: '{' is a literal brace; skip to the closing quote.
        const end = s.indexOf("'", i + 1);
        i = end === -1 ? s.length : end + 1;
      } else if (c === "{") {
        i++;
        parseArgument();
      } else if (c === "}") {
        if (depth === 0) throw new Error(`unbalanced "}" at ${i}`);
        return;
      } else i++;
    }
    if (depth > 0) throw new Error("unclosed \"{\"");
  }

  function parseArgument() {
    const name = readWord();
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`bad argument name "${name}"`);
    skipWs();
    if (s[i] === "}") {
      i++;
      args.add(`${name}:simple`);
      return;
    }
    if (s[i] !== ",") throw new Error(`expected "," or "}" after {${name}`);
    i++;
    const type = readWord();
    args.add(`${name}:${type}`);
    skipWs();
    if (!BRANCHING.has(type)) {
      // {n, number} or {n, number, ::style} — skip to the closing brace.
      const end = s.indexOf("}", i);
      if (end === -1) throw new Error(`unclosed {${name}, ${type}`);
      i = end + 1;
      return;
    }
    if (s[i] !== ",") throw new Error(`expected "," after {${name}, ${type}`);
    i++;
    const selectors = [];
    for (;;) {
      skipWs();
      if (s[i] === "}") {
        i++;
        break;
      }
      if (i >= s.length) throw new Error(`unclosed {${name}, ${type}`);
      const sel = readWord();
      if (sel.startsWith("offset:")) continue;
      skipWs();
      if (s[i] !== "{") throw new Error(`expected "{" after selector "${sel}" in {${name}}`);
      i++;
      selectors.push(sel);
      parseText(1);
      i++; // the branch's closing "}"
    }
    if (!selectors.includes("other")) problems.push(`{${name}, ${type}} has no "other" branch`);
  }

  parseText(0);
  return { args: [...args].sort(), problems };
}

const flatten = (obj, prefix = "") =>
  Object.entries(obj).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    return v && typeof v === "object" && !Array.isArray(v) ? flatten(v, key) : [[key, v]];
  });

export function loadLocale(locale, dir = MESSAGES_DIR) {
  return new Map(flatten(JSON.parse(readFileSync(join(dir, `${locale}.json`), "utf8"))));
}

/** Mismatches for one locale against English: [{ key, problem }]. */
export function placeholderMismatches(en, msgs) {
  const out = [];
  for (const [key, src] of en) {
    if (typeof src !== "string" || !msgs.has(key)) continue;
    const value = msgs.get(key);
    if (typeof value !== "string") {
      out.push({ key, problem: "not a string" });
      continue;
    }
    let want, got;
    try {
      want = icuSignature(src);
    } catch (e) {
      out.push({ key, problem: `en is not valid ICU: ${e.message}` });
      continue;
    }
    try {
      got = icuSignature(value);
    } catch (e) {
      out.push({ key, problem: `not valid ICU: ${e.message}` });
      continue;
    }
    const w = want.args.join(" "), g = got.args.join(" ");
    if (w !== g) out.push({ key, problem: `arguments [${g}] != en [${w}]` });
    for (const p of got.problems) out.push({ key, problem: p });
  }
  return out;
}

export function allLocales(dir = MESSAGES_DIR) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => basename(f, ".json"))
    .filter((l) => l !== "en");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const en = loadLocale("en");
  let total = 0;
  for (const locale of allLocales()) {
    for (const { key, problem } of placeholderMismatches(en, loadLocale(locale))) {
      console.error(`[placeholders] ${locale}: ${key} — ${problem}`);
      total++;
    }
  }
  if (total) {
    console.error(`\nplaceholder check FAILED — ${total} mismatch(es)`);
    process.exit(1);
  }
  console.log("placeholder check passed");
}
