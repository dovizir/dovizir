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
//   ACK_PAYOUTS   comma-separated FeeTreasury payout ids you proposed and have
//                 checked (silences them; any OTHER pending payout still alerts)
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

// Audit D-C: the maintainer key alone can pay out the WHOLE InsuranceFund
// (both halves) through FeeTreasury after a 7-day public delay, and only the
// maintainer can cancel. Accepted for launch; this check is the monitoring
// that makes the delay worth something: every pending payout FAILS health
// (so it alerts every run, all week) until it is executed, cancelled, or
// explicitly acknowledged with ACK_PAYOUTS=<id>,<id>. A payout above the
// maintenance half (i.e. one that dips into the overseeing half) is flagged.
if (dep.feeTreasury) await check("treasury payouts", async () => {
  const tAbi = parseAbi([
    "function payoutCount() view returns (uint256)",
    "function payoutOf(uint256 id) view returns ((address to, uint96 amount, uint64 readyAt))",
  ]);
  const fAbi = parseAbi(["function maintenanceShare() view returns (uint256)", "function totalReserves() view returns (uint256)"]);
  const acked = new Set((env.ACK_PAYOUTS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const n = await pub.readContract({ address: dep.feeTreasury, abi: tAbi, functionName: "payoutCount" });
  const maint = await pub.readContract({ address: dep.insuranceFund, abi: fAbi, functionName: "maintenanceShare" });
  const total = await pub.readContract({ address: dep.insuranceFund, abi: fAbi, functionName: "totalReserves" });
  const usd = (v) => (Number(v) / 1e6).toFixed(2);
  const pending = [];
  // Ids are never reused; a done/cancelled payout reads readyAt = 0. The list
  // is short (one entry per maintainer proposal), so a full scan is fine.
  for (let id = 0n; id < n; id++) {
    const p = await pub.readContract({ address: dep.feeTreasury, abi: tAbi, functionName: "payoutOf", args: [id] });
    if (BigInt(p.readyAt) === 0n) continue; // executed or cancelled
    const when = new Date(Number(p.readyAt) * 1000).toISOString();
    const over = BigInt(p.amount) > maint ? " ABOVE MAINTENANCE HALF" : "";
    const all = BigInt(p.amount) >= total && total > 0n ? " = WHOLE FUND" : "";
    pending.push({ id: id.toString(), msg: `#${id} ${usd(p.amount)} USDT -> ${p.to} executable ${when}${over}${all}` });
  }
  const loud = pending.filter((p) => !acked.has(p.id));
  if (loud.length) throw new Error(`PENDING PAYOUT ${loud.map((p) => p.msg).join("; ")} — cancel with FeeTreasury.cancel(id) if not yours`);
  return pending.length ? `${pending.length} pending, all acknowledged` : `none pending (fund ${usd(total)} USDT)`;
});

if (problems.length && env.ALERT_WEBHOOK_URL) {
  await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: `Dovizir health: ${problems.join(" | ")}` }) }).catch(() => {});
}
process.exit(problems.length ? 1 : 0);
