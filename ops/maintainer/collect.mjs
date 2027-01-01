#!/usr/bin/env node
// collect.mjs — finds public evidence for the open business checks and adds it
// to them. It decides nothing. See README.md.
//   INDEXER_URL           https://dovizir.com/_indexer, or http://127.0.0.1:<port>
//   COLLECTOR_TOKEN_FILE  file with the collector token (not readable by everybody)
//   BUSINESS_DETAILS      for tests: JSON file { "0x<sarraf>": { website, telegram, instagram, phone, address } },
//                         used for a sarraf that gave the server nothing
// Options:
//   --dry-run          print the evidence, post nothing
//   --force            also decisions checked in the last 3 days
//   --subject 0x…      only look up this sarraf and print it; one in BUSINESS_DETAILS needs no server and no token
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
  if (!/^[\x21-\x7e]{32,512}$/.test(token)) throw new Error("the token file does not hold one token of 32 characters or more");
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

/** An open decision about a sarraf's business. */
const isOurs = (d) => KINDS.includes(d.kind) && !d.closedAt && ADDRESS.test(d.subject?.toLowerCase() ?? "");

/** Not looked at recently, or never with the details as they are now. */
export function isDue(decision, { details, changedAt = null }, now) {
  if (!isOurs(decision)) return false;
  const mine = decision.evidence.filter((e) => CHECKS.includes(e.check) && now - e.checkedAt < AGAIN_AFTER && e.checkedAt > (changedAt ?? 0));
  return details ? !mine.some((e) => e.check !== "details-given") : mine.length === 0;
}

/** The server's two routes for this program, and the details a sarraf gave there. */
export function connect({ base, token, fetchApi = fetch }) {
  const call = async (path, what, body) => {
    const r = await fetchApi(base + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!r.ok) throw new Error(`the server answered ${r.status} to ${what}`);
    return body ? null : r.json();
  };
  return {
    open: async () => (await call("/maintainer/decisions?state=open", "the list of decisions")).decisions,
    details: (subject) => call(`/business-details/${subject.toLowerCase()}`, "the business details"),
    post: (id, evidence) => call(`/maintainer/decisions/${encodeURIComponent(id)}/evidence`, "the evidence", evidence),
  };
}

/**
 * The server keeps a result until the same check is sent again. One found for
 * earlier details (another website, say) must not stay there as if it were
 * about these.
 */
export function forget(before, found, now) {
  const again = new Set(found.evidence.map((e) => e.check));
  const old = before.filter((e) => CHECKS.includes(e.check) && !again.has(e.check));
  return { ...found, evidence: [...found.evidence, ...old.map(({ check }) => ({ check, verdict: "unknown", found: "Nothing to look up in the details as they are now. An earlier result was for other details.", checkedAt: now }))] };
}

/** @returns {{posted: number, failed: number}} */
export async function run({ server, businesses = new Map(), get, now = () => Math.floor(Date.now() / 1000), dryRun = false, force = false, log = console.log }) {
  let posted = 0, failed = 0;
  for (const d of (await server.open()).filter(isOurs)) {
    try {
      const given = await server.details(d.subject);
      given.details ??= businesses.get(d.subject.toLowerCase());
      if (!isDue(force ? { ...d, evidence: [] } : d, given, now())) continue;
      const found = forget(d.evidence, await gather({ subject: d.subject, ...given, get, now }), now());
      if (dryRun) log(JSON.stringify({ id: d.id, ...found }, null, 2));
      else await server.post(d.id, found);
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
  const businesses = env.BUSINESS_DETAILS ? readBusinesses(env.BUSINESS_DETAILS) : new Map();
  const server = () => connect({ base: serverBase(env.INDEXER_URL), token: readToken(env.COLLECTOR_TOKEN_FILE) });
  const get = createFetcher();
  if (o.subject) {
    if (!ADDRESS.test(o.subject.toLowerCase())) throw new Error("--subject needs an account address");
    const details = businesses.get(o.subject.toLowerCase());
    const given = details ? { details } : await server().details(o.subject);
    return console.log(JSON.stringify(await gather({ subject: o.subject, ...given, get }), null, 2));
  }
  const r = await run({ server: server(), businesses, get, dryRun: o["dry-run"], force: o.force });
  console.log(`${r.posted} posted, ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => { console.error(`collect: ${e.message}`); process.exitCode = 1; });
