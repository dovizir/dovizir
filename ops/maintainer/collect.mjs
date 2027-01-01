#!/usr/bin/env node
// collect.mjs — finds public evidence for the open business checks and adds it
// to them. It decides nothing. See README.md.
//   INDEXER_URL           https://dovizir.com/_indexer, or http://127.0.0.1:<port>
//   COLLECTOR_TOKEN_FILE  file with the collector token (not readable by everybody)
//   BUSINESS_DETAILS      JSON file: { "0x<sarraf>": { website, telegram, instagram, phone, address } }
// Options:
//   --dry-run          print the evidence, post nothing
//   --force            also decisions checked in the last 3 days
//   --subject 0x…      only look up this sarraf of BUSINESS_DETAILS and print it: no server, no token
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CHECKS, DAY, gather } from "./checks.mjs";
import { createFetcher } from "./safe-fetch.mjs";

const KINDS = ["business-check", "business-recheck"];
const AGAIN_AFTER = 3 * DAY;
const ADDRESS = /^0x[0-9a-f]{40}$/;

export function readToken(path) {
  if (!path) throw new Error("COLLECTOR_TOKEN_FILE is not set");
  if (statSync(path).mode & 0o007) throw new Error("the token file can be read by everybody: chmod 600 it");
  const token = readFileSync(path, "utf8").trim();
  if (!/^[\x21-\x7e]{16,512}$/.test(token)) throw new Error("the token file does not hold one token");
  return token;
}

/** The token travels only to this address: https, or this machine. */
export function serverBase(raw) {
  const u = new URL(raw ?? "");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error("INDEXER_URL must be https, or http on this machine");
  return u.href.replace(/\/+$/, "");
}

export function readBusinesses(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return new Map(Object.entries(raw).map(([a, d]) => [a.toLowerCase(), d]));
}

/** Open, about a sarraf, and not looked at recently. New details are looked up at once if none were known before. */
export function isDue(decision, hasDetails, now) {
  if (!KINDS.includes(decision.kind) || decision.closedAt || !ADDRESS.test(decision.subject?.toLowerCase() ?? "")) return false;
  const mine = decision.evidence.filter((e) => CHECKS.includes(e.check) && now - e.checkedAt < AGAIN_AFTER);
  return hasDetails ? !mine.some((e) => e.check !== "details-given") : mine.length === 0;
}

/** @returns {{posted: number, failed: number}} */
export async function run({ base, token, businesses, get, fetchApi = fetch, now = () => Math.floor(Date.now() / 1000), dryRun = false, force = false, log = console.log }) {
  const api = async (path, body) => {
    const r = await fetchApi(base + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!r.ok) throw new Error(`the server answered ${r.status} to ${body ? "the evidence" : "the list of decisions"}`);
    return body ? null : r.json();
  };
  const { decisions } = await api("/maintainer/decisions?state=open");
  let posted = 0, failed = 0;
  for (const d of decisions) {
    const details = businesses.get(d.subject?.toLowerCase());
    if (!isDue(force ? { ...d, evidence: [] } : d, !!details, now())) continue;
    try {
      const found = await gather({ subject: d.subject, details, get, now });
      if (dryRun) log(JSON.stringify({ id: d.id, ...found }, null, 2));
      else await api(`/maintainer/decisions/${encodeURIComponent(d.id)}/evidence`, found);
      posted += dryRun ? 0 : 1;
      log(`${d.subject}: ${found.evidence.map((e) => `${e.check}=${e.verdict}`).join(" ")}`);
    } catch (e) {
      failed++;
      log(`FAIL ${d.subject}: ${e.message}`);
    }
  }
  return { posted, failed };
}

async function main() {
  const { values: o } = parseArgs({ options: { "dry-run": { type: "boolean" }, force: { type: "boolean" }, subject: { type: "string" } } });
  const env = process.env;
  if (!env.BUSINESS_DETAILS) throw new Error("BUSINESS_DETAILS is not set");
  const businesses = readBusinesses(env.BUSINESS_DETAILS);
  const get = createFetcher();
  if (o.subject) {
    const details = businesses.get(o.subject.toLowerCase());
    if (!details) throw new Error("BUSINESS_DETAILS has nothing for this account");
    return console.log(JSON.stringify(await gather({ subject: o.subject, details, get }), null, 2));
  }
  const r = await run({ base: serverBase(env.INDEXER_URL), token: readToken(env.COLLECTOR_TOKEN_FILE), businesses, get, dryRun: o["dry-run"], force: o.force });
  console.log(`${r.posted} posted, ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => { console.error(`collect: ${e.message}`); process.exitCode = 1; });
