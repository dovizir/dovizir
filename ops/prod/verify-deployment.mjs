#!/usr/bin/env node
// verify-deployment.mjs <deployments/<chainId>.json> [rpcUrl]   (or RPC_URL=…)
// The go/no-go gate after a v1 deployment: reads the chain and checks EVERY
// wiring invariant DeployV1 is supposed to establish. Exits non-zero on any
// failure. Run it on qa after deploy-v1.sh and on Celo before announcing.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { redact } from "./health-lib.mjs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, parseAbi, getAddress } = require("viem");

const [file, rpcArg] = process.argv.slice(2);
if (!file) { console.error("usage: verify-deployment.mjs <deployments/<chainId>.json> [rpcUrl]"); process.exit(2); }
const d = JSON.parse(readFileSync(file, "utf8"));
const rpc = rpcArg ?? process.env.RPC_URL; // no default: a local port may be another chain
if (!rpc) { console.error("verify-deployment: pass rpcUrl or set RPC_URL"); process.exit(2); }
// viem errors quote the RPC URL, API key included: not into a terminal log.
process.on("uncaughtException", (e) => { console.error(redact(e?.stack ?? String(e), [rpc])); process.exit(1); });
const pub = createPublicClient({ transport: http(rpc) });
const DEAD = "0x000000000000000000000000000000000000dEaD";
const UNLIMITED = 2n ** 256n - 1n; // DeployV1's caps: no limit
const CAPS = { wallet: BigInt(process.env.EXPECT_WALLET_CAP ?? UNLIMITED), sarraf: BigInt(process.env.EXPECT_SARRAF_CAP ?? UNLIMITED) };
const capLine = (name, cap) => (cap === UNLIMITED ? `no ${name} cap (unlimited)` : `${name} cap = ${cap / 1_000_000n} USDT`);

// Production backing token per chain (Tether's own USDT; Celo = production).
const TETHER = { 42220: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e", 8453: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2" };
let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? "  ✓" : "  ✗"} ${what}`); if (!cond) failures++; };
const r = (address, sig, args = []) =>
  pub.readContract({ address, abi: parseAbi([`function ${sig}`]), functionName: sig.split("(")[0], args });
const eq = (a, b) => getAddress(a) === getAddress(b);

const chainId = await pub.getChainId();
ok(chainId === Number(d.chainId), `chain id ${chainId} matches the deployment file (${d.chainId})`);
const SYM = [42220, 11142220].includes(chainId) ? "CELO" : "ETH";
if (TETHER[chainId]) ok(getAddress(d.usdt) === getAddress(TETHER[chainId]), `backing token is Tether's USDT on chain ${chainId}`);

console.log("code present");
for (const k of ["usdt", "iouToken", "sarrafRegistry", "memberRegistry", "reservePool", "kycRegistry",
  "recoveryModule", "protocolGuard", "paymaster", "entryPoint", "cbFactory", "costTreasury", "tankSwap", "shopEscrow", "tomanEscrow", "stepRouter", "sealedPay"]) {
  if (!d[k]) { ok(false, `${k} listed`); continue; }
  if (k === "tankSwap" && BigInt(d[k]) === 0n) { console.log("  · no USDT top-up swap on this chain"); continue; }
  ok((await pub.getCode({ address: d[k] }))?.length > 2, `${k} ${d[k]}`);
}

console.log("token + pool wiring");
ok(eq(await r(d.iouToken, "reservePool() view returns (address)"), d.reservePool), "IouToken.reservePool = ReservePool");
ok(eq(await r(d.iouToken, "noteVault() view returns (address)"), DEAD), "IouToken.noteVault = DEAD (no notes in v1)");
ok(eq(await r(d.iouToken, "guard() view returns (address)"), d.protocolGuard), "IouToken.guard = ProtocolGuard");
ok(eq(await r(d.reservePool, "guard() view returns (address)"), d.protocolGuard), "ReservePool.guard = ProtocolGuard");
ok(eq(await r(d.reservePool, "usdt() view returns (address)"), d.usdt), "ReservePool.usdt = backing token");
ok(eq(await r(d.reservePool, "iou() view returns (address)"), d.iouToken), "ReservePool.iou = IouToken");
ok(eq(await r(d.reservePool, "redeemFeeSink() view returns (address)"), d.costTreasury), "ReservePool.redeemFeeSink = CostTreasury (no insurance fund)");
ok(eq(await r(d.memberRegistry, "reservePool() view returns (address)"), d.reservePool), "MemberRegistry.reservePool");
ok(eq(await r(d.sarrafRegistry, "reservePool() view returns (address)"), d.reservePool), "SarrafRegistry.reservePool");

console.log("guard rails");
ok(eq(await r(d.protocolGuard, "maintainer() view returns (address)"), d.maintainer), "ProtocolGuard.maintainer");
ok((await r(d.protocolGuard, "defaultWalletCap() view returns (uint256)")) === CAPS.wallet, capLine("wallet", CAPS.wallet));
ok((await r(d.protocolGuard, "defaultSarrafCap() view returns (uint256)")) === CAPS.sarraf, capLine("sarraf", CAPS.sarraf));
ok((await r(d.protocolGuard, "paused() view returns (bool)")) === false, "not paused");
// The backing-average window is immutable (audit A2). A mainnet deploy must use
// the 7-day production window (a leaked TWAB_WINDOW=900 from a testnet shell
// would not). Mainnets = DeployV1._requireProductionParams' list.
const twab = await r(d.sarrafRegistry, "TWAB_WINDOW() view returns (uint256)");
if ([42220, 8453, 42161].includes(chainId) || TETHER[chainId] || process.env.EXPECT_TWAB_WINDOW)
  ok(twab === BigInt(process.env.EXPECT_TWAB_WINDOW ?? 7 * 86400), `sarraf backing average window ${twab}s (production: 7 days)`);
else console.log(`  · sarraf backing average window ${twab}s (testnet)`);

// evaluateFor is maintainer-only (read through pool → guard). eth_call it on a
// never-certified target, so both callers revert, for different reasons.
const refusal = (account) => pub.simulateContract({ account, address: d.sarrafRegistry, abi: parseAbi(["function evaluateFor(address)"]), functionName: "evaluateFor", args: [DEAD] })
  .then(() => "no revert", (e) => e.shortMessage ?? String(e));
ok((await refusal(DEAD)).includes("SarrafRegistry: not maintainer"), "evaluateFor refuses a third party");
ok((await refusal(d.maintainer)).includes("SarrafRegistry: not certified"), "evaluateFor is the maintainer's");

const redeemBps = await r(d.protocolGuard, "redeemFeeBps() view returns (uint256)");
ok((await r(d.protocolGuard, "MAX_REDEEM_FEE_BPS() view returns (uint256)")) === 50n && redeemBps <= 50n, `redeem fee ${redeemBps} bps (ceiling 50)`);

console.log("deposit charge");
// A fresh deployment: 0.1%, ceiling 0.3%. Later runs
// only require the invariants (the rate may have moved within them).
const pool = (sig, args) => r(d.reservePool, sig, args);
const costs = (sig, args) => r(d.costTreasury, sig, args);
ok(eq(await pool("feeTreasury() view returns (address)"), d.costTreasury), "ReservePool.feeTreasury = CostTreasury");
const rate = await r(d.protocolGuard, "issuanceFeeBps() view returns (uint256)");
ok((await r(d.protocolGuard, "MAX_ISSUANCE_FEE_BPS() view returns (uint256)")) === 30n && rate <= 30n, `deposit charge ${rate} bps (ceiling 30)`);
ok(eq(await costs("maintainer() view returns (address)"), d.maintainer), "CostTreasury.maintainer");
ok(eq(await costs("reservePool() view returns (address)"), d.reservePool), "CostTreasury.reservePool");
ok(eq(await costs("tanks() view returns (address)"), d.paymaster), "CostTreasury.tanks = paymaster");
ok(eq(await costs("usdt() view returns (address)"), d.usdt), "CostTreasury.usdt = backing token");
ok(eq(await costs("sarrafs() view returns (address)"), d.sarrafRegistry), "CostTreasury.sarrafs = SarrafRegistry (who votes on cost claims)");
if (d.tankSwap) ok(eq(await costs("swap() view returns (address)"), d.tankSwap), "CostTreasury swap = tankSwap");
const priceRef = await costs("priceRef() view returns (address)");
if (d.tankSwap && BigInt(d.tankSwap) !== 0n) ok((await pub.getCode({ address: priceRef }))?.length > 2, `CostTreasury price reference ${priceRef}`);

console.log("shop escrow");
// Unlisted, the escrow would be capped under 1,000 hawala for good.
ok(await r(d.iouToken, "holdingExempt(address) view returns (bool)", [d.shopEscrow]), "IouToken: the shop escrow may hold any amount");
ok(await r(d.paymaster, "isTarget(address) view returns (bool)", [d.shopEscrow]), "Paymaster sponsors shop escrow calls");
// The paymaster's one escrow slot holds the StepRouter, which forwards shop
// steps to the shop escrow and answers toman steps from the toman escrow.
ok(eq(await r(d.paymaster, "shopEscrow() view returns (address)"), d.stepRouter), "Paymaster.shopEscrow = StepRouter (escrow steps)");
ok(eq(await r(d.shopEscrow, "paymaster() view returns (address)"), d.stepRouter), "ShopEscrow.paymaster = StepRouter");
ok(eq(await r(d.shopEscrow, "iou() view returns (address)"), d.iouToken), "ShopEscrow.iou");
ok(eq(await r(d.shopEscrow, "members() view returns (address)"), d.memberRegistry), "ShopEscrow.members");
ok(eq(await r(d.shopEscrow, "sarrafs() view returns (address)"), d.sarrafRegistry), "ShopEscrow.sarrafs");
ok(eq(await r(d.shopEscrow, "maintainer() view returns (address)"), d.maintainer), "ShopEscrow.maintainer");

console.log("toman escrow + step router");
ok(eq(await r(d.stepRouter, "paymaster() view returns (address)"), d.paymaster), "StepRouter.paymaster");
ok(eq(await r(d.stepRouter, "shopEscrow() view returns (address)"), d.shopEscrow), "StepRouter.shopEscrow");
ok(eq(await r(d.stepRouter, "tomanEscrow() view returns (address)"), d.tomanEscrow), "StepRouter.tomanEscrow");
ok(await r(d.iouToken, "holdingExempt(address) view returns (bool)", [d.tomanEscrow]), "IouToken: the toman escrow may hold any amount");
ok(await r(d.paymaster, "isTarget(address) view returns (bool)", [d.tomanEscrow]), "Paymaster sponsors toman escrow calls");
ok(eq(await r(d.reservePool, "handOutEscrow() view returns (address)"), d.tomanEscrow), "ReservePool.handOutEscrow = TomanEscrow");
ok(eq(await r(d.tomanEscrow, "iou() view returns (address)"), d.iouToken), "TomanEscrow.iou");
ok(eq(await r(d.tomanEscrow, "members() view returns (address)"), d.memberRegistry), "TomanEscrow.members");
ok(eq(await r(d.tomanEscrow, "sarrafs() view returns (address)"), d.sarrafRegistry), "TomanEscrow.sarrafs");

console.log("sealed payments");
ok(eq(await r(d.stepRouter, "sealedPay() view returns (address)"), d.sealedPay), "StepRouter.sealedPay");
ok(await r(d.iouToken, "holdingExempt(address) view returns (bool)", [d.sealedPay]), "IouToken: sealed payments may hold any amount");
ok(await r(d.paymaster, "isTarget(address) view returns (bool)", [d.sealedPay]), "Paymaster sponsors sealed payment calls");
ok(eq(await r(d.sealedPay, "iou() view returns (address)"), d.iouToken), "SealedPay.iou");
ok(eq(await r(d.sealedPay, "members() view returns (address)"), d.memberRegistry), "SealedPay.members");
ok(eq(await r(d.sealedPay, "sarrafs() view returns (address)"), d.sarrafRegistry), "SealedPay.sarrafs");
ok(eq(await r(d.sealedPay, "maintainer() view returns (address)"), d.maintainer), "SealedPay.maintainer");
const opener = await r(d.sealedPay, "opener() view returns (address)");
if (BigInt(opener) === 0n) console.log("  · no opener set: sealed payments only come back until the maintainer calls setOpener (ops/prod/seal-opener.mjs)");
else console.log(`  · opened by ${opener} (compare with ops/prod/seal-opener.mjs)`);

console.log("accounts");
ok(eq(await r(d.recoveryModule, "memberRegistry() view returns (address)"), d.memberRegistry), "RecoveryModule.memberRegistry");
// Unset, leave() reverts and the deployer could still wire any module (one-time slot).
ok(eq(await r(d.memberRegistry, "recovery() view returns (address)"), d.recoveryModule), "MemberRegistry.recovery = RecoveryModule");
ok(!eq(d.maintainer, await r(d.iouToken, "deployer() view returns (address)")), "maintainer ≠ deployer (IouToken.deployer)");

// Unset, no sarraf without a certification could ever add a member.
ok(eq(await r(d.memberRegistry, "paymaster() view returns (address)"), d.paymaster), "MemberRegistry.paymaster = paymaster");
console.log(`  · a new sarraf needs ${Number(await r(d.memberRegistry, "newSarrafGas() view returns (uint256)")) / 1e18} ${SYM} in its tank to add a member`);
// With the 7-day average, this wallet decides who is certified: named by the
// deployment itself, and neither the deployer nor the maintainer (dev chain: the maintainer).
const approver = await r(d.sarrafRegistry, "businessApprover() view returns (address)");
if (chainId === 31337) console.log(`  · business approver ${approver} (dev chain)`);
else {
  ok(BigInt(approver) !== 0n, `business approver set: ${approver}`);
  ok(!eq(approver, d.maintainer), "business approver is not the maintainer");
  ok(!eq(approver, await r(d.sarrafRegistry, "deployer() view returns (address)")), "business approver is not the deployer");
}

console.log("recovery");
// Unwired, an account without recovery words could hold any amount.
ok(eq(await r(d.iouToken, "holdingGate() view returns (address)"), d.recoveryModule), "IouToken.holdingGate = RecoveryModule (no words, under 1,000)");
ok((await r(d.iouToken, "NO_WORDS_LIMIT() view returns (uint256)")) === 1_000_000_000n, "no-words limit is 1,000");
ok(eq(await r(d.recoveryModule, "maintainer() view returns (address)"), d.maintainer), "RecoveryModule.maintainer");
const signer = await r(d.recoveryModule, "dovizirRecoverer() view returns (address)");
if (BigInt(signer) === 0n) console.log("  · Dovizir recovery signer unset: phone + email recovery is off on chain");
else {
  ok(!eq(signer, d.maintainer), `Dovizir recovery signer ${signer} is not the maintainer`);
  ok(!eq(signer, await r(d.iouToken, "deployer() view returns (address)")), "Dovizir recovery signer is not the deployer");
}

ok(eq(await r(d.memberRegistry, "kyc() view returns (address)"), d.kycRegistry), "MemberRegistry.kyc = kycRegistry (no membership without a level)");

console.log("paymaster");
const P = d.paymaster;
ok(eq(await r(P, "entryPoint() view returns (address)"), d.entryPoint), "Paymaster.entryPoint");
ok(eq(await r(P, "owner() view returns (address)"), d.maintainer), "Paymaster.owner = maintainer");
ok(eq(await r(P, "accountFactory() view returns (address)"), d.cbFactory), "Paymaster.accountFactory = Coinbase factory");
ok(eq(await r(P, "members() view returns (address)"), d.memberRegistry), "Paymaster.members");
ok(eq(await r(P, "sarrafs() view returns (address)"), d.sarrafRegistry), "Paymaster.sarrafs");
ok(eq(await r(P, "recovery() view returns (address)"), d.recoveryModule), "Paymaster.recovery");
ok(eq(await r(P, "usdt() view returns (address)"), d.usdt), "Paymaster.usdt");
for (const k of ["iouToken", "reservePool", "memberRegistry", "sarrafRegistry", "kycRegistry", "recoveryModule"])
  ok(await r(P, "isTarget(address) view returns (bool)", [d[k]]), `target: ${k}`);
ok(!(await r(P, "isTarget(address) view returns (bool)", [d.usdt])), "USDT is NOT a general target");
// The USDT top-up swap: replaceable by the maintainer, checked against what it
// should point at. On Celo: Tether, CELO's ERC-20 face, Uniswap v3's router and
// the deep CELO/USDT pool.
const swap = await r(P, "topUpSwap() view returns (address)");
ok(eq(swap, d.tankSwap), "Paymaster.topUpSwap = tankSwap");
if (BigInt(swap) !== 0n) {
  ok(eq(await r(swap, "usdt() view returns (address)"), d.usdt), "tankSwap.usdt = backing token");
  ok(eq(await r(swap, "paymaster() view returns (address)"), P), "tankSwap.paymaster");
  if (chainId === 42220) {
    ok(eq(await r(swap, "celo() view returns (address)"), "0x471EcE3750Da237f93B8E339c536989b8978a438"), "tankSwap.celo = CELO token");
    ok(eq(await r(swap, "router() view returns (address)"), "0x5615CDAb10dc425a742d643d949a7F474C01abc4"), "tankSwap.router = Uniswap SwapRouter02");
    ok(eq(await r(swap, "pool() view returns (address)"), "0x6cde5f5a192fBf3fD84df983aa6DC30dbd9f8Fac"), "tankSwap.pool = CELO/USDT 0.01%");
  }
}
const rate5 = BigInt(swap) !== 0n ? await r(swap, "quoteUsdtToCelo(uint256) view returns (uint256)", [5_000_000n]) : 0n;
if (BigInt(swap) !== 0n) console.log(`  · 5 USDT buys ${Number(rate5) / 1e18} ${SYM} at the pool's spot price`);
for (const k of ["protocolGuard", "paymaster"])
  ok(!(await r(P, "isTarget(address) view returns (bool)", [d[k]])), `not a target: ${k}`);
const dep = await r(P, "getDeposit() view returns (uint256)");
const [, , , , info] = [0, 0, 0, 0, await pub.readContract({ address: d.entryPoint, abi: parseAbi(["function getDepositInfo(address) view returns ((uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime))"]), functionName: "getDepositInfo", args: [P] })];
const own = await r(P, "maintainerFund() view returns (uint256)");
console.log(`  · deposit ${Number(dep) / 1e18} ${SYM} (maintainer's ${Number(own) / 1e18}, the rest sarrafs' tanks), stake ${Number(info.stake) / 1e18} ${SYM}, unstake delay ${info.unstakeDelaySec}s`);
// The caps are immutable: they must fit this chain's fee market (Celo base fee 200 gwei).
const block = await pub.getBlock();
const capFee = await r(P, "maxFeePerGas() view returns (uint256)");
ok(capFee >= (block.baseFeePerGas ?? 0n) * 2n, `paymaster maxFeePerGas ${Number(capFee) / 1e9} gwei ≥ 2× current base fee (${Number(block.baseFeePerGas ?? 0n) / 1e9} gwei)`);
const warnOnly = process.env.ALLOW_UNFUNDED === "1";
const funded = info.staked && own > 0n;
if (warnOnly && !funded) console.log("  ! paymaster not yet staked/funded (ALLOW_UNFUNDED=1)");
else ok(funded, "paymaster staked and funded (maintainer step)");

console.log(failures ? `\n${failures} CHECK(S) FAILED — do not go live` : "\nALL CHECKS PASSED");
process.exit(failures ? 1 : 0);
