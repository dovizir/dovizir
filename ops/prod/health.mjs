#!/usr/bin/env node
// health.mjs — run every 5 min from cron. Checks the things that strand users
// when they fail, prints one line each, exits non-zero on any failure, and (if
// ALERT_WEBHOOK_URL is set) POSTs a short JSON alert {text}.
//   APP_URL       https://dovizir.com            (expects 200)
//   INDEXER_URL   https://dovizir.com/_indexer   (expects /health, lag < 50 blocks)
//   BUNDLER_URL   https://dovizir.com/_bundler/rpc
//   RPC_URL       chain RPC         DEPLOYMENT  path to deployments/<chainId>.json
//   EXECUTOR      bundler executor address (alert below MIN_EXECUTOR, native coin)
//   MIN_PAYMASTER alert threshold for the paymaster deposit, native coin
//   Defaults: Celo (42220/11142220) 200 / 20 CELO (~4k sponsored ops of headroom);
//   ETH chains 0.05 / 0.02 ETH. (MIN_*_ETH are still read as aliases.)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, parseAbi, formatEther, parseEther } = require("viem");

const env = process.env;
const pub = createPublicClient({ transport: http(env.RPC_URL) });
const dep = JSON.parse(readFileSync(env.DEPLOYMENT, "utf8"));
const celo = [42220, 11142220].includes(Number(dep.chainId));
const SYM = celo ? "CELO" : "ETH";
const MIN_PM = env.MIN_PAYMASTER ?? env.MIN_PAYMASTER_ETH ?? (celo ? "200" : "0.05");
const MIN_EX = env.MIN_EXECUTOR ?? env.MIN_EXECUTOR_ETH ?? (celo ? "20" : "0.02");
const problems = [];
const check = async (name, fn) => {
  try { const msg = await fn(); console.log(`ok   ${name}: ${msg}`); }
  catch (e) { const m = `${name}: ${e.message ?? e}`; console.log(`FAIL ${m}`); problems.push(m); }
};
const timed = (url, opts = {}) => fetch(url, { ...opts, signal: AbortSignal.timeout(10_000) });

await check("app", async () => { const r = await timed(env.APP_URL); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); return "200"; });
await check("indexer", async () => {
  const r = await timed(`${env.INDEXER_URL}/health`); if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const h = await r.json(); const head = await pub.getBlockNumber();
  const last = BigInt(h.lastSyncedBlock ?? 0); const lag = head - last;
  if (lag > 50n) throw new Error(`lagging ${lag} blocks`); return `lag ${lag}`;
});
await check("bundler", async () => {
  const r = await timed(env.BUNDLER_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_supportedEntryPoints", params: [] }) });
  const j = await r.json(); if (!j.result?.some((a) => a.toLowerCase() === dep.entryPoint.toLowerCase())) throw new Error("EntryPoint not served");
  return "serving EntryPoint v0.6";
});
await check("paymaster deposit", async () => {
  const d = await pub.readContract({ address: dep.paymaster, abi: parseAbi(["function getDeposit() view returns (uint256)"]), functionName: "getDeposit" });
  if (d < parseEther(MIN_PM)) throw new Error(`LOW: ${formatEther(d)} ${SYM} — top up (maintainer: deposit())`);
  return `${formatEther(d)} ${SYM}`;
});
if (env.EXECUTOR) await check("bundler executor", async () => {
  const b = await pub.getBalance({ address: env.EXECUTOR });
  if (b < parseEther(MIN_EX)) throw new Error(`LOW: ${formatEther(b)} ${SYM}`);
  return `${formatEther(b)} ${SYM}`;
});
await check("protocol", async () => {
  const p = await pub.readContract({ address: dep.protocolGuard, abi: parseAbi(["function paused() view returns (bool)"]), functionName: "paused" });
  if (p) throw new Error("PAUSED"); return "running";
});

if (problems.length && env.ALERT_WEBHOOK_URL) {
  await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: `Dovizir health: ${problems.join(" | ")}` }) }).catch(() => {});
}
process.exit(problems.length ? 1 : 0);
