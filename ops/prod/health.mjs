#!/usr/bin/env node
// health.mjs — run every 5 min from cron. Checks the things that strand users
// when they fail, prints one line each, exits non-zero on any failure, and (if
// ALERT_WEBHOOK_URL is set) POSTs a short JSON alert {text}.
//   APP_URL       https://dovizir.com            (expects 200)
//   INDEXER_URL   https://dovizir.com/_indexer   (expects /health, lag < 50 blocks)
//   BUNDLER_URL   https://dovizir.com/_bundler/rpc
//   RPC_URL       chain RPC         DEPLOYMENT  path to deployments/<chainId>.json
//   EXECUTOR      bundler executor address (alert below MIN_EXECUTOR_ETH, default 0.02)
//   MIN_PAYMASTER_ETH  alert threshold for the paymaster deposit (default 0.05)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, parseAbi, formatEther, parseEther } = require("viem");

const env = process.env;
const pub = createPublicClient({ transport: http(env.RPC_URL) });
const dep = JSON.parse(readFileSync(env.DEPLOYMENT, "utf8"));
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
  if (d < parseEther(env.MIN_PAYMASTER_ETH ?? "0.05")) throw new Error(`LOW: ${formatEther(d)} ETH — top up (maintainer: deposit())`);
  return `${formatEther(d)} ETH`;
});
if (env.EXECUTOR) await check("bundler executor", async () => {
  const b = await pub.getBalance({ address: env.EXECUTOR });
  if (b < parseEther(env.MIN_EXECUTOR_ETH ?? "0.02")) throw new Error(`LOW: ${formatEther(b)} ETH`);
  return `${formatEther(b)} ETH`;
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
