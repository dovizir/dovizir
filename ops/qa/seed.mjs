#!/usr/bin/env node
/**
 * seed.mjs — the qa demo world, idempotent (safe to re-run).
 *
 *   صرافی گلستان (anvil #1) — deposits USDT, waits out the 7-day TWAB by
 *     time-warp, certifies; profile name + logo.
 *   Offline-notes personas (carver, seller1, seller2, redeemer) — members,
 *     carver holds hawala, the double-spend insurance fund holds reserves.
 *
 * Only for a DEV chain: it time-warps and signs with public anvil keys.
 *   ANVIL_RPC=http://127.0.0.1:<port> QA_HOME=<state dir> node ops/qa/seed.mjs
 * (ops/qa/env.sh exports both for the qa stack.)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../..");
// ops/ is not a workspace package: borrow viem from the indexer's deps.
const req = createRequire(`${REPO}/services/indexer/package.json`);
const load = (m) => import(pathToFileURL(req.resolve(m)).href);
const { createPublicClient, createTestClient, createWalletClient, http, keccak256, parseAbi, toBytes } = await load("viem");
const { privateKeyToAccount } = await load("viem/accounts");
// No default for either: a guessed port or home is some other stack's live chain.
const RPC = process.env.ANVIL_RPC;
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 31337);
const QA_HOME = process.env.QA_HOME;
if (!RPC || !QA_HOME) throw new Error("seed.mjs: set ANVIL_RPC and QA_HOME (your own dev chain and its state dir)");
if (CHAIN_ID !== 31337) throw new Error(`seed.mjs refuses chain ${CHAIN_ID}: dev chain only`);

const dep = JSON.parse(readFileSync(`${QA_HOME}/deployments/${CHAIN_ID}.json`, "utf8"));
const out = `${REPO}/packages/contracts/out`;
const abi = (n) => JSON.parse(readFileSync(`${out}/${n}.sol/${n}.json`, "utf8")).abi;

// Same keys as apps/spa/src/lib/notes/personas.ts (anvil's public dev keys).
const KEYS = {
  sarraf: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  carver: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  seller1: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  seller2: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  redeemer: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
};
const A = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, privateKeyToAccount(v)]));

const chain = { id: CHAIN_ID, name: "dovizir-qa", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const testc = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
const send = async (who, address, a, functionName, args = []) => {
  const w = createWalletClient({ account: who, chain, transport: http(RPC) });
  const hash = await w.writeContract({ address, abi: a, functionName, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return r;
};
const read = (address, a, functionName, args = []) => pub.readContract({ address, abi: a, functionName, args });
const usd = (v) => (Number(v) / 1e6).toLocaleString("en-US");

const [usdtAbi, poolAbi, sarregAbi, memregAbi, fundAbi, iouAbi] =
  ["MockUsdt", "ReservePool", "SarrafRegistry", "MemberRegistry", "InsuranceFund", "IouToken"].map(abi);
const TRANCHE = BigInt(A.sarraf.address);

async function main() {
  console.log(`   seeding ${RPC} (chain ${CHAIN_ID})`);

  // 1. Sarraf: deposit (mints its own hawala) → 7-day TWAB (time-warped) → certified.
  if (!(await read(dep.sarrafRegistry, sarregAbi, "isCertified", [A.sarraf.address]))) {
    const DEPOSIT = 3_000_000_000000n; // 3M mUSDT (6 dp)
    await send(A.sarraf, dep.usdt, usdtAbi, "mint", [A.sarraf.address, DEPOSIT]);
    await send(A.sarraf, dep.usdt, usdtAbi, "approve", [dep.reservePool, DEPOSIT]);
    await send(A.sarraf, dep.reservePool, poolAbi, "deposit", [DEPOSIT]);
    await testc.increaseTime({ seconds: 7 * 86400 + 1 });
    await testc.mine({ blocks: 1 });
    await send(A.sarraf, dep.sarrafRegistry, sarregAbi, "evaluate");
    console.log("   ✓ صرافی گلستان certified");
  } else console.log("   · sarraf already certified");

  // The sarraf's tank pays its members' gas; the dev-chain swap needs coin to sell.
  const paymasterAbi = abi("DovizirPaymaster");
  if ((await read(dep.paymaster, paymasterAbi, "tankOf", [A.sarraf.address])) === 0n) {
    const w = createWalletClient({ account: A.sarraf, chain, transport: http(RPC) });
    const hash = await w.writeContract({ address: dep.paymaster, abi: paymasterAbi, functionName: "depositFor", args: [A.sarraf.address], value: 5n * 10n ** 18n });
    await pub.waitForTransactionReceipt({ hash });
    console.log("   ✓ sarraf's network-fee tank filled");
  }
  // Put in with stock(), never a bare balance (see MockTankSwap.stocked).
  const swapAbi = parseAbi(["function stocked() view returns (uint256)", "function stock() payable"]);
  // null: a mock deployed before stock() existed, already holding its coin.
  const stocked = await read(dep.tankSwap, swapAbi, "stocked").catch(() => null);
  if (stocked === 0n) {
    await testc.setBalance({ address: A.sarraf.address, value: 2000n * 10n ** 18n });
    const w = createWalletClient({ account: A.sarraf, chain, transport: http(RPC) });
    const hash = await w.writeContract({ address: dep.tankSwap, abi: swapAbi, functionName: "stock", value: 1000n * 10n ** 18n });
    await pub.waitForTransactionReceipt({ hash });
  }

  // The sarraf issues out of its own hawala. After deploy-v1.sh it is already
  // certified with less than steps 3 and 4 issue, so deposit what is missing.
  const needCarver = (await read(dep.iouToken, iouAbi, "balanceOf", [A.carver.address, TRANCHE])) < 50_000_000000n;
  const needInsurance = (await read(dep.insuranceFund, fundAbi, "totalReserves")) < 10_000_000000n;
  const toIssue = (needCarver ? 80_000_000000n : 0n) + (needInsurance ? 1_200_000_000000n : 0n);
  const short = toIssue - (await read(dep.iouToken, iouAbi, "balanceOf", [A.sarraf.address, TRANCHE]));
  if (short > 0n) {
    const pay = (short * 1000n) / 997n + 1n; // covers the deposit charge at any rate up to its ceiling
    await send(A.sarraf, dep.usdt, usdtAbi, "mint", [A.sarraf.address, pay]);
    await send(A.sarraf, dep.usdt, usdtAbi, "approve", [dep.reservePool, pay]);
    await send(A.sarraf, dep.reservePool, poolAbi, "deposit", [pay]);
    console.log(`   ✓ sarraf deposited ${usd(pay)} more`);
  }

  // 2. Members.
  for (const name of ["carver", "seller1", "seller2", "redeemer"]) {
    if (!(await read(dep.memberRegistry, memregAbi, "isMember", [A[name].address]))) {
      await send(A.sarraf, dep.memberRegistry, memregAbi, "addMember", [A[name].address]);
      console.log(`   ✓ member ${name} ${A[name].address}`);
    }
  }

  // 3. Carver holds hawala to carve into offline notes.
  if (needCarver) {
    await send(A.sarraf, dep.reservePool, poolAbi, "issue", [A.carver.address, 80_000_000000n]);
    console.log("   ✓ issued 80,000 to carver");
  }

  // 4. The double-spend insurance fund needs reserves to make a victim whole;
  //    the 0.9% redemption fee is what fills it.
  if (needInsurance) {
    await send(A.sarraf, dep.reservePool, poolAbi, "issue", [A.redeemer.address, 1_200_000_000000n]);
    await send(A.redeemer, dep.reservePool, poolAbi, "redeem", [A.sarraf.address, 1_120_000_000000n]);
    console.log("   ✓ insurance reserves funded via a redemption");
  }

  // 5. Profile (served by the indexer only while the sarraf is certified).
  const profiles = `${QA_HOME}/sarraf-profiles.json`;
  const map = existsSync(profiles) ? JSON.parse(readFileSync(profiles, "utf8")) : {};
  map[A.sarraf.address] = { name: "صرافی گلستان", logo: "/logos/golestan.svg" };
  writeFileSync(profiles, JSON.stringify(map, null, 2) + "\n");

  console.log(`   hawala    ${usd(await read(dep.reservePool, poolAbi, "backingOf", [A.sarraf.address]))} USDT`);
  console.log(`   insurance ${usd(await read(dep.insuranceFund, fundAbi, "totalReserves"))} USDT reserves`);
  console.log(`   invite    ${process.env.PUBLIC_ORIGIN ?? "https://qa.dovizir.com"}/welcome?sarraf=s-${keccak256(toBytes(A.sarraf.address.toLowerCase())).slice(2, 14)}`); // SDK sarrafSlug
}
main().catch((e) => { console.error(e.shortMessage ?? e); process.exit(1); });
