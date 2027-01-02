#!/usr/bin/env node
// measure-gas.mjs — MEASURE (not compute) the gas of every sponsored flow the
// app sends, on a Celo fork, through a real Alto, with the real EntryPoint
// v0.6 + Coinbase Smart Wallet v1.1 factory and a P-256 PASSKEY owner signing
// real WebAuthn assertions (verified on-chain by the RIP-7212 precompile at
// 0x100, as on Celo mainnet: start anvil with --celo).
//
// For each op it records Alto's unsponsored estimate (what sponsor.ts starts
// from), the sponsored fields actually sent (sponsor.ts padding + paymaster
// overhead), the EntryPoint's actualGasUsed (what the paymaster deposit is
// charged for) and the bundle transaction's receipt gasUsed. Prints a
// markdown table and writes JSON to $OUT (default ./gas-measurements.json).
//
// Usage (see measure-gas-fork.sh, which sets everything up):
//   E2E_DEPLOYMENT=…/42220.json ANVIL_RPC=http://127.0.0.1:18545 SARRAF_KEY=0x…(anvil dev key) \
//     services/indexer/node_modules/.bin/tsx ops/prod/measure-gas.mjs http://127.0.0.1:14337/rpc
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const viem = require("viem");
const { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, defineChain, decodeEventLog } = viem;
const { privateKeyToAccount } = require("viem/accounts");
const { toCoinbaseSmartAccount, createBundlerClient, formatUserOperationRequest } = require("viem/account-abstraction");
const vreq = createRequire(require.resolve("viem"));
const { P256, PublicKey, Signature, WebAuthnP256, Hex: OxHex } = vreq("ox");
const { operationEnd, sponsoredGasFields, readPaymasterCaps, sendFuelUserOperation } = await import("../../packages/sdk/src/sponsor.ts");
const { tankAbi, tankSwapAbi, minimumOut } = await import("../../packages/sdk/src/tank.ts");

const dep = JSON.parse(readFileSync(process.env.E2E_DEPLOYMENT, "utf8"));
const RPC = process.env.ANVIL_RPC;
const BUNDLER = process.argv[2];
const OUT = process.env.OUT ?? "gas-measurements.json";
const chain = defineChain({ id: 42220, name: "celo-fork", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 300 });
const sarraf = privateKeyToAccount(process.env.SARRAF_KEY);
const desk = createWalletClient({ account: sarraf, chain, transport: http(RPC) });
/** Desk txs (sent as plain txs here) — their execution gas sizes the call cap
 *  for a desk running on a sponsored smart account. */
const deskGas = {};
const sendDesk = async (address, abi, functionName, args) => {
  const r = await pub.waitForTransactionReceipt({ hash: await desk.writeContract({ address, abi: parseAbi(abi), functionName, args }) });
  deskGas[functionName] = Math.max(deskGas[functionName] ?? 0, Number(r.gasUsed));
  return r;
};

/** A passkey owner: a P-256 key signing real WebAuthn assertions (authenticatorData
 *  + clientDataJSON, as a phone's secure element would), so on-chain verification
 *  costs exactly what a real member's does. */
function passkey() {
  const privateKey = P256.randomPrivateKey();
  const publicKey = PublicKey.toHex(P256.getPublicKey({ privateKey }), { includePrefix: false });
  const owner = {
    id: "measure", publicKey, type: "webAuthn",
    async sign({ hash }) {
      const { payload, metadata } = WebAuthnP256.getSignPayload({ challenge: hash, rpId: "dovizir.com", origin: "https://dovizir.com" });
      const signature = P256.sign({ payload, privateKey, hash: true });
      return { signature: Signature.toHex(signature), webauthn: metadata, raw: {} };
    },
    async signMessage({ message }) { return this.sign({ hash: viem.hashMessage(message) }); },
    async signTypedData(p) { return this.sign({ hash: viem.hashTypedData(p) }); },
  };
  return { owner, x: OxHex.slice(publicKey, 0, 32), y: OxHex.slice(publicKey, 32, 64) };
}

const caps = await readPaymasterCaps(pub, dep.paymaster);
// connector.ts's fees (2x base + 0.001 gwei tip), priced at Celo's REAL base
// fee (CELO_BASE_FEE, default 200 gwei): the fork's base fee decays on empty
// blocks, which would hide a maxCostPerOp refusal at mainnet prices.
const REAL_BASE = BigInt(process.env.CELO_BASE_FEE ?? 200_000_000_000);
const fees = async () => {
  const b = await pub.getBlock();
  const base = b.baseFeePerGas > REAL_BASE ? b.baseFeePerGas : REAL_BASE;
  const tip = 1_000_000n;
  return { maxFeePerGas: base * 2n + tip, maxPriorityFeePerGas: tip };
};
const EP_EVENT = parseAbi(["event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)"]);
const rows = [];

/** sponsor.ts's path, step by step, recording every number. */
async function measure(label, account, calls) {
  const bundler = createBundlerClient({ account, client: pub, transport: http(BUNDLER) });
  const f = await fees();
  const draft = await bundler.prepareUserOperation({ account, calls, paymasterAndData: "0x", ...f, parameters: ["factory", "fees", "nonce", "signature"] });
  const est = await bundler.estimateUserOperationGas({ ...draft, account, paymasterAndData: "0x", stateOverride: [{ address: account.address, balance: 10n ** 18n }] });
  Object.assign(draft, est);
  const op = { ...draft, ...sponsoredGasFields(draft, f, dep.paymaster, caps, await operationEnd(pub)) };
  op.signature = await account.signUserOperation(op);
  const hash = await bundler.request({ method: "eth_sendUserOperation", params: [formatUserOperationRequest(op), account.entryPoint.address] });
  const r = await bundler.waitForUserOperationReceipt({ hash, timeout: 60_000 });
  const ev = r.receipt.logs.map((l) => { try { return decodeEventLog({ abi: EP_EVENT, ...l }); } catch { return null; } }).find((e) => e?.args.userOpHash === hash);
  const row = {
    op: label, success: r.success, initCode: !!draft.factory, calls: calls.length,
    est: { pvg: est.preVerificationGas, vgl: est.verificationGasLimit, cgl: est.callGasLimit },
    sent: { pvg: op.preVerificationGas, vgl: op.verificationGasLimit, cgl: op.callGasLimit },
    actualGasUsed: ev ? ev.args.actualGasUsed : BigInt(r.actualGasUsed),
    bundleTxGasUsed: r.receipt.gasUsed,
    prefundAtRealFee: (op.callGasLimit + 3n * op.verificationGasLimit + op.preVerificationGas) * op.maxFeePerGas,
    userOpBytes: (formatUserOperationRequest(op).callData.length - 2) / 2,
  };
  rows.push(row);
  console.log(`${r.success ? "✓" : "✗"} ${label}: est pvg ${row.est.pvg} vgl ${row.est.vgl} cgl ${row.est.cgl} · actual ${row.actualGasUsed} · tx ${row.bundleTxGasUsed}`);
  if (!r.success) throw new Error(`${label} reverted`);
  await new Promise((res) => setTimeout(res, 1500)); // one block past, as connector.ts settles
  return row;
}

const abi = {
  setRecoverer: parseAbi(["function setRecoverer(address)"]),
  cancel: parseAbi(["function cancel(address)"]),
  leave: parseAbi(["function leave(address)"]),
  iou: parseAbi(["function safeTransferFrom(address,address,uint256,uint256,bytes)"]),
};
const call = (to, a, functionName, args) => ({ to, data: encodeFunctionData({ abi: a, functionName, args }) });
const tranche = BigInt(sarraf.address);

const A = passkey(), B = passkey();
const acctA = await toCoinbaseSmartAccount({ client: pub, owners: [A.owner, dep.recoveryModule], version: "1.1" });
const acctB = await toCoinbaseSmartAccount({ client: pub, owners: [B.owner, dep.recoveryModule], version: "1.1" });
for (const a of [acctA, acctB]) await sendDesk(dep.memberRegistry, ["function addMember(address)"], "addMember", [a.address]);
// 1. The app's real first op: deploy + setRecoverer(invite sarraf). (@handles
// are off chain: claiming one is a signature, not an operation.)
await measure("first op: deploy + setRecoverer", acctA, [
  call(dep.recoveryModule, abi.setRecoverer, "setRecoverer", [sarraf.address]),
]);
// 1b. acctB is deployed by its own first op, so step 2's transfer goes to a live account.
await measure("first op: deploy + setRecoverer (second account)", acctB, [
  call(dep.recoveryModule, abi.setRecoverer, "setRecoverer", [sarraf.address]),
]);

// 2. A pay transfer (IouToken.safeTransferFrom A → B), after the desk issues to A.
await sendDesk(dep.reservePool, ["function issue(address,uint256)"], "issue", [acctA.address, 100_000_000n]);
await measure("pay transfer (IOU safeTransferFrom)", acctA, [
  call(dep.iouToken ?? dep.iou, abi.iou, "safeTransferFrom", [acctA.address, acctB.address, tranche, 10_000_000n, "0x"]),
]);

// 3. setRecoverer batch: an already-deployed account's next write gets the opt-in prepended.
await measure("setRecoverer batch (setRecoverer + pay)", acctB, [
  call(dep.recoveryModule, abi.setRecoverer, "setRecoverer", [sarraf.address]),
  call(dep.iouToken ?? dep.iou, abi.iou, "safeTransferFrom", [acctB.address, acctA.address, tranche, 1_000_000n, "0x"]),
]);

// 4. The recovery veto: the desk initiates, the account cancels (single execute — the paymaster's veto path).
const NEW = passkey();
await sendDesk(dep.recoveryModule, ["function initiate(address,bytes32,bytes32)"], "initiate", [acctA.address, NEW.x, NEW.y]);
await measure("cancel veto (recovery cancel)", acctA, [call(dep.recoveryModule, abi.cancel, "cancel", [acctA.address])]);

// 5. leave() (decision/member-consent): plain, and with a pending recovery it cancels.
let hasLeave = false;
try {
  await pub.simulateContract({ address: dep.memberRegistry, abi: abi.leave, functionName: "leave", args: ["0x0000000000000000000000000000000000000000"], account: acctB.address });
  hasLeave = true;
} catch (e) {
  console.log(`(leave not measured: ${String(e.shortMessage ?? e.message).split("\n")[0]})`);
}
if (hasLeave) {
  await measure("leave (plain)", acctB, [call(dep.memberRegistry, abi.leave, "leave", ["0x0000000000000000000000000000000000000000"])]);
  await sendDesk(dep.recoveryModule, ["function initiate(address,bytes32,bytes32)"], "initiate", [acctA.address, NEW.x, NEW.y]);
  await measure("leave (cancels pending recovery)", acctA, [call(dep.memberRegistry, abi.leave, "leave", ["0x0000000000000000000000000000000000000000"])]);
}

// 6. A brand-new desk with USDT and no CELO fills its own tank in one op, then
//    (6b) takes what is left back as USDT.
const tank = (who) => pub.readContract({ address: dep.paymaster, abi: tankAbi, functionName: "tankOf", args: [who] });
const usdtAbi = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function name() view returns (string)"]);
const holder = process.env.USDT_HOLDER;
const D = passkey();
const desk2 = await toCoinbaseSmartAccount({ client: pub, owners: [D.owner, dep.recoveryModule], version: "1.1" });
await pub.request({ method: "anvil_impersonateAccount", params: [holder] });
await pub.request({ method: "anvil_setBalance", params: [holder, "0x56BC75E2D63100000"] });
const fund = await pub.request({ method: "eth_sendTransaction", params: [{ from: holder, to: dep.usdt, data: encodeFunctionData({ abi: usdtAbi, functionName: "transfer", args: [desk2.address, 20_000_000n] }) }] });
await pub.waitForTransactionReceipt({ hash: fund });
const quote = await pub.readContract({ address: dep.tankSwap, abi: tankSwapAbi, functionName: "quoteUsdtToCelo", args: [5_000_000n] });
const bundler2 = createBundlerClient({ account: desk2, client: pub, transport: http(BUNDLER) });
const fuelHash = await sendFuelUserOperation({
  bundler: bundler2, account: desk2, paymaster: dep.paymaster, token: dep.usdt,
  tokenName: await pub.readContract({ address: dep.usdt, abi: usdtAbi, functionName: "name" }),
  chainId: 42220, usdtAmount: 5_000_000n, minCeloOut: minimumOut(quote),
  validBefore: (await pub.getBlock()).timestamp + 3600n, fees, caps,
});
const fuelReceipt = await bundler2.waitForUserOperationReceipt({ hash: fuelHash, timeout: 60_000 });
if (!fuelReceipt.success) throw new Error("top-up reverted");
const afterFuel = await tank(desk2.address);
if (afterFuel === 0n) throw new Error("top-up did not reach the tank");
console.log(`✓ top-up 5 USDT (deploys the desk account): actual ${fuelReceipt.actualGasUsed} · tank ${Number(afterFuel) / 1e18} CELO · quote ${Number(quote) / 1e18}`);
await new Promise((res) => setTimeout(res, 1500));
// The new desk's first deposit (approve, then deposit: two ops, as the app
// sends them), sponsored from the tank it just filled.
await measure("desk approve USDT", desk2, [
  call(dep.usdt, parseAbi(["function approve(address,uint256)"]), "approve", [dep.reservePool, 10_000_000n]),
]);
await measure("desk first deposit", desk2, [
  call(dep.reservePool, parseAbi(["function deposit(uint256)"]), "deposit", [10_000_000n]),
]);
const swapAbiFull = parseAbi(["function sellCelo(uint256,address) returns (uint256)"]);
const before = await pub.readContract({ address: dep.usdt, abi: usdtAbi, functionName: "balanceOf", args: [desk2.address] });
await measure("tank withdrawal to USDT (withdraw + sellCelo)", desk2, [
  call(dep.paymaster, tankAbi, "withdraw", [dep.tankSwap, 2n ** 256n - 1n]),
  call(dep.tankSwap, swapAbiFull, "sellCelo", [0n, desk2.address]),
]);
const back = (await pub.readContract({ address: dep.usdt, abi: usdtAbi, functionName: "balanceOf", args: [desk2.address] })) - before;
console.log(`✓ withdrawn as ${Number(back) / 1e6} USDT; ${Number(await tank(desk2.address)) / 1e18} CELO of unused reservation stays`);
console.log(`sarraf tank spent: ${100 - Number(await tank(sarraf.address)) / 1e18} CELO`);

const j = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? Number(x) : x), 2);
writeFileSync(OUT, j({ caps, rows, deskGas }));
console.log("desk tx gasUsed (incl. 21k intrinsic):", deskGas);
console.log("\n| op | Alto est PVG | est VGL | est CGL | sent PVG / VGL / CGL | actualGasUsed | bundle tx gasUsed |\n|---|---|---|---|---|---|---|");
for (const r of rows) console.log(`| ${r.op} | ${r.est.pvg} | ${r.est.vgl} | ${r.est.cgl} | ${r.sent.pvg} / ${r.sent.vgl} / ${r.sent.cgl} | ${r.actualGasUsed} | ${r.bundleTxGasUsed} |`);
process.exit(0); // viem clients keep sockets open
