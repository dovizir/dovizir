#!/usr/bin/env node
// reputation-repro.mjs: the attacks of ops/prod/reputation-repro.sh (run it
// through that script; it sets up the fork, the deployment and a real Alto).
//
// Each scenario makes sponsored ops PASS Alto's first validation
// (eth_sendUserOperation) and then flips state DovizirPaymaster's
// validatePaymasterUserOp reads, then reports Alto's reputation entry for the
// paymaster (opsSeen / opsIncluded / status: 0 ok, 1 throttled, 2 banned).
// Alto 0.0.21 bans at opsSeen/10 > opsIncluded + 50 and throttles at
// > opsIncluded + 10 (mempool/reputationManager.js getStatus), with no decay.
//
// Scenarios (args; default all):
//   second-validation  the sarraf removeMember()s its own Sybil members after
//                      their ops entered the mempool, BEFORE the bundler's 2nd
//                      validation (shouldSkip): the op fails AA33 there.
//   same-block         the same removal lands in the SAME block as the bundle,
//                      ahead of it: Alto's 2nd validation and filterOps passed,
//                      handleOps reverts on-chain (FailedOp AA33); an honest
//                      bystander op is in the bundle too.
//   quota              shared sarraf budget at its last op: K members' ops all
//                      pass alone, but inside one bundle op 2..K are deferred
//                      (AA32): filterOps drops them.
//   recovery-cancel    a REMOVED member's sponsored recovery veto; the sarraf
//                      (initiatedBy) cancels its own request before bundling.
//   erc1271-owner      a STRANGER's self-paid CSW (CB factory initCode, so it
//                      passes the account checks) whose owner is a contract
//                      with a timestamp-parity ERC-1271 isValidSignature: it
//                      passes Alto's simulation and reverts the bundle at
//                      inclusion, on our executor's gas. With PROD_TOPOLOGY=1 the
//                      guard must refuse every such op (always run by the gate).
//   penalty-breaker    (PROD_TOPOLOGY=1, always run by the gate) the guard's
//                      per-sender penalty, executor breaker and slot squatting.
//   flood              (PROD_TOPOLOGY=1, always run by the gate; rc4) 64 attacker
//                      IPs of one /24, then 32 spread over 32 /24s, flood every
//                      rate lane of the guard while an honest member pays from
//                      its own IP: none of its calls may be refused.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const {
  createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, defineChain, keccak256, toHex,
  encodeAbiParameters, pad, numberToHex,
} = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const { toCoinbaseSmartAccount, createBundlerClient } = require("viem/account-abstraction");
const { operationEnd, sponsoredGasFields, readPaymasterCaps } = await import("../../packages/sdk/src/sponsor.ts");
const { formatUserOperationRequest } = require("viem/account-abstraction");

const dep = JSON.parse(readFileSync(process.env.DEP, "utf8"));
const RPC = process.env.RPC, BUNDLER = process.env.BUNDLER;
const EP = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";
const chain = defineChain({ id: 42220, name: "celo-fork", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 250 });
const sarraf = privateKeyToAccount(process.env.SARRAF_KEY);
const deployer = privateKeyToAccount(process.env.DEPLOYER_KEY);
const bystanderEoa = privateKeyToAccount(process.env.BYSTANDER_KEY);
const sw = createWalletClient({ account: sarraf, chain, transport: http(RPC) });
const dw = createWalletClient({ account: deployer, chain, transport: http(RPC) });
const caps = await readPaymasterCaps(pub, dep.paymaster);

const REG = parseAbi([
  "function addMember(address)", "function removeMember(address)", "function isMember(address) view returns (bool)",
]);
const SR = parseAbi(["function setAccepting(bool)"]);
const REC = parseAbi([
  "function setRecoverer(address)", "function initiate(address,bytes32,bytes32)", "function cancel(address)",
]);
const FACTORY = parseAbi(["function createAccount(bytes[] owners, uint256 nonce) payable returns (address)"]);
const CB_FACTORY = "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842";

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw Object.assign(new Error(r.error.message), { rpcError: r.error });
  return r.result;
}
// The harness's own debug_* calls go to Alto itself (BUNDLER_ADMIN): with
// PROD_TOPOLOGY=1, BUNDLER is bundler-guard, which refuses them.
const BUNDLER_ADMIN = process.env.BUNDLER_ADMIN || BUNDLER;
const bundler = (m, p) => rpc(m.startsWith("debug_") ? BUNDLER_ADMIN : BUNDLER, m, p);
const anvil = (m, p) => rpc(RPC, m, p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rep() {
  let all = await bundler("debug_bundler_dumpReputation", [EP]);
  // With ALTO_V06_TRACER_FIX the dump also lands, unclamped, in this file.
  if (process.env.REPUTATION_RAW) all = JSON.parse(readFileSync(process.env.REPUTATION_RAW, "utf8"));
  const e = all.find((x) => x.address.toLowerCase() === dep.paymaster.toLowerCase());
  if (!e) return { opsSeen: 0n, opsIncluded: 0n, status: 0n };
  return { opsSeen: BigInt(e.opsSeen), opsIncluded: BigInt(e.opsIncluded), status: BigInt(e.status ?? 0) };
}
const STATUS = ["ok", "THROTTLED", "BANNED"];
const fmt = (r) => `opsSeen=${r.opsSeen} opsIncluded=${r.opsIncluded} status=${STATUS[Number(r.status)]}`;
async function settle(ms = 4000) { await sleep(ms); }
async function mempoolSize() { return (await bundler("debug_bundler_dumpMempool", [EP])).length; }

// --- accounts ------------------------------------------------------------
let seq = 0;
async function newAccount(tag) {
  const owner = privateKeyToAccount(keccak256(toHex(`repro-${tag}-${seq++}`)));
  const account = await toCoinbaseSmartAccount({ client: pub, owners: [owner], version: "1.1" });
  const ownersBytes = [encodeAbiParameters([{ type: "address" }], [owner.address])];
  await pub.waitForTransactionReceipt({ hash: await dw.writeContract({ address: CB_FACTORY, abi: FACTORY, functionName: "createAccount", args: [ownersBytes, 0n] }) });
  return { account, owner };
}
async function tx(w, args) { return pub.waitForTransactionReceipt({ hash: await w.writeContract(args) }); }
async function addMembers(list) {
  for (const m of list) {
    if (!(await pub.readContract({ address: dep.memberRegistry, abi: REG, functionName: "isMember", args: [m.account.address] })))
      await tx(sw, { address: dep.memberRegistry, abi: REG, functionName: "addMember", args: [m.account.address] });
  }
}

// --- userops ---------------------------------------------------------------
const fees = async () => {
  const b = await pub.getBlock();
  const tip = 1_000_000n;
  return { maxFeePerGas: b.baseFeePerGas * 2n + tip, maxPriorityFeePerGas: tip };
};
let estCache;
async function signedOp(m, calls, feeOverride) {
  const bc = createBundlerClient({ account: m.account, client: pub, transport: http(BUNDLER) });
  const f = feeOverride ?? (await fees());
  const draft = await bc.prepareUserOperation({ account: m.account, calls, paymasterAndData: "0x", ...f, parameters: ["factory", "fees", "nonce", "signature"] });
  if (!estCache) {
    estCache = await bc.estimateUserOperationGas({ ...draft, account: m.account, paymasterAndData: "0x", stateOverride: [{ address: m.account.address, balance: 10n ** 18n }] });
    estCache.callGasLimit = estCache.callGasLimit < 120_000n ? 120_000n : estCache.callGasLimit;
  }
  const op = { ...draft, ...estCache, ...sponsoredGasFields({ ...estCache }, f, dep.paymaster, caps, await operationEnd(pub)) };
  op.signature = await m.account.signUserOperation(op);
  return op;
}
async function send(op) {
  return bundler("eth_sendUserOperation", [formatUserOperationRequest(op), EP]);
}
let flipBit = false;
const harmlessCall = () => [{ to: dep.sarrafRegistry, data: encodeFunctionData({ abi: SR, functionName: "setAccepting", args: [(flipBit = !flipBit)] }) }];

async function receipt(hash) { return bundler("eth_getUserOperationReceipt", [hash]).catch(() => null); }

// --- anvil mining control -------------------------------------------------
async function pauseMining() { await anvil("evm_setIntervalMining", [0]); await anvil("evm_setAutomine", [false]); }
async function resumeMining() { await anvil("evm_setIntervalMining", [1]); }
async function pendingTxs() {
  const c = await anvil("txpool_content", []);
  return Object.values(c.pending ?? {}).flatMap((byNonce) => Object.values(byNonce));
}

// ==========================================================================
const results = [];
function record(name, before, after, extra = "") {
  const line = `${name}: before ${fmt(before)} → after ${fmt(after)} ${extra}`;
  console.log(`   RESULT ${line}`);
  results.push(line);
}

// One honest op first: the paymaster has a reputation entry and opsIncluded=1.
async function honestBaseline(members) {
  console.log("== baseline: one honest sponsored op, auto bundling");
  let h;
  try { h = await send(await signedOp(members[0], harmlessCall())); } catch (e) {
    console.log(`   honest op REFUSED by Alto at eth_sendUserOperation: ${e.message.slice(0, 140)}…`);
    return false;
  }
  for (let i = 0; i < 60 && !(await receipt(h)); i++) await sleep(500);
  console.log(`   honest op included: ${!!(await receipt(h))}; ${fmt(await rep())}`);
  return true;
}

// Fresh Sybils every round: a flipped op stays in Alto's mempool (re-added
// after its failed 2nd validation), so a re-added member would revive it.
async function freshSybils(k, tag) {
  const out = [];
  let dn = await pub.getTransactionCount({ address: deployer.address, blockTag: "pending" });
  const hs = [];
  for (let i = 0; i < k; i++) {
    const owner = privateKeyToAccount(keccak256(toHex(`repro-${tag}-${seq++}`)));
    const account = await toCoinbaseSmartAccount({ client: pub, owners: [owner], version: "1.1" });
    const ownersBytes = [encodeAbiParameters([{ type: "address" }], [owner.address])];
    hs.push(await dw.writeContract({ address: CB_FACTORY, abi: FACTORY, functionName: "createAccount", args: [ownersBytes, 0n], nonce: dn++, gas: 400_000n, ...HARNESS_FEES }));
    out.push({ account, owner });
  }
  for (const h of hs) await pub.waitForTransactionReceipt({ hash: h });
  await sarrafTxs(out.map((m) => ({ address: dep.memberRegistry, abi: REG, functionName: "addMember", args: [m.account.address] })));
  return out;
}
// The harness's own txs pay a fixed 1000 gwei cap: viem's estimate can land under the
// pinned 200 gwei base fee right after a burst ("fee cap lower than the block base fee").
const HARNESS_FEES = { maxFeePerGas: 1_000n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n };
// Many sarraf txs at once (explicit nonces), then wait for all.
async function sarrafTxs(calls) {
  let n = await pub.getTransactionCount({ address: sarraf.address, blockTag: "pending" });
  const hs = [];
  for (const c of calls) hs.push(await sw.writeContract({ ...c, nonce: n++, gas: 150_000n, ...HARNESS_FEES }));
  for (const h of hs) await pub.waitForTransactionReceipt({ hash: h });
}

async function scenarioSecondValidation(k, rounds) {
  console.log(`== second-validation: ${k} fresh Sybil members x ${rounds} rounds, removal mined BEFORE the bundler's 2nd validation`);
  await bundler("debug_bundler_setBundlingMode", ["manual"]);
  const before = await rep();
  let failed = 0;
  for (let r = 0; r < rounds; r++) {
    const members = await freshSybils(k, `sv${r}`);
    const hashes = [];
    let refused;
    for (const m of members) {
      try { hashes.push(await send(await signedOp(m, harmlessCall()))); }
      catch (e) { refused = e.message; break; }
    }
    if (refused) {
      console.log(`   round ${r + 1}: eth_sendUserOperation REFUSED after ${failed + hashes.length} flipped ops: ${refused.slice(0, 120)}`);
      record("second-validation", before, await rep(), `(${failed + hashes.length} ops flipped; then: ${refused.slice(0, 90)})`);
      await bundler("debug_bundler_setBundlingMode", ["auto"]);
      return;
    }
    await sarrafTxs(members.map((m) => ({ address: dep.memberRegistry, abi: REG, functionName: "removeMember", args: [m.account.address] })));
    await bundler("debug_bundler_sendBundleNow", []).catch(() => {}); // 2nd validation fails for every op
    failed += hashes.length;
    const st = await bundler("pimlico_getUserOperationStatus", [hashes[0]]).catch((e) => ({ status: e.message }));
    console.log(`   round ${r + 1}: mempool ${await mempoolSize()}, op status ${st.status}, ${fmt(await rep())}`);
  }
  await bundler("debug_bundler_setBundlingMode", ["auto"]);
  record("second-validation", before, await rep(), `(${failed} ops flipped after 1st validation)`);
}

async function scenarioSameBlock(k, rounds, bystander) {
  console.log(`== same-block: ${k} fresh Sybil members + 1 honest bystander x ${rounds} rounds, removal in the bundle's block, ahead of it`);
  await bundler("debug_bundler_setBundlingMode", ["manual"]);
  const before = await rep();
  let reverted = 0, bystanderIncluded = 0;
  for (let r = 0; r < rounds; r++) {
    const members = await freshSybils(k, `sb${r}`);
    const hashes = [];
    for (const m of members) hashes.push(await send(await signedOp(m, harmlessCall())));
    const bh = await send(await signedOp(bystander, harmlessCall()));
    await pauseMining();
    let nonce = await pub.getTransactionCount({ address: sarraf.address, blockTag: "pending" });
    for (const m of members) {
      await sw.writeContract({ address: dep.memberRegistry, abi: REG, functionName: "removeMember", args: [m.account.address],
        nonce: nonce++, gas: 80_000n, maxFeePerGas: 1_000n * 10n ** 9n, maxPriorityFeePerGas: 100n * 10n ** 9n });
    }
    await bundler("debug_bundler_sendBundleNow", []).catch((e) => console.log(`   sendBundleNow: ${e.message}`));
    let bundleTx;
    for (let i = 0; i < 40 && !bundleTx; i++) {
      bundleTx = (await pendingTxs()).find((t) => t.to?.toLowerCase() === EP.toLowerCase());
      if (!bundleTx) await sleep(250);
    }
    await anvil("evm_mine", []);
    await resumeMining();
    if (bundleTx) {
      const rc = await pub.waitForTransactionReceipt({ hash: bundleTx.hash });
      if (rc.status === "reverted") reverted++;
      if (r === 0) console.log(`   round 1: bundle tx ${bundleTx.hash} ${rc.status} (gas ${rc.gasUsed})`);
    } else console.log(`   round ${r + 1}: no bundle tx reached the pool`);
    await settle(3000); // Alto sees the reverted bundle (processRevertedBundle), resubmits the bystander
    await bundler("debug_bundler_sendBundleNow", []).catch(() => {});
    for (let i = 0; i < 20 && !(await receipt(bh)); i++) await sleep(500);
    if (await receipt(bh)) bystanderIncluded++;
    if (r === 0 || r === rounds - 1) console.log(`   round ${r + 1}: ${fmt(await rep())}`);
  }
  await bundler("debug_bundler_setBundlingMode", ["auto"]);
  record("same-block", before, await rep(), `(${reverted}/${rounds} bundles reverted on-chain; bystander included ${bystanderIncluded}/${rounds} after resubmission)`);
}

async function scenarioQuota(k, rounds) {
  console.log(`== quota: sarraf budget at its last op, ${k} members' ops in one bundle x ${rounds} rounds`);
  const limit = await pub.readContract({ address: dep.paymaster, abi: parseAbi(["function sarrafOpsPerDay() view returns (uint256)"]), functionName: "sarrafOpsPerDay" });
  // sarrafUsageOf is slot 7 (forge inspect DovizirPaymaster storageLayout);
  // Usage packs day | count<<64 | ahead<<128. Stands in for the sarraf having
  // spent limit-1 sponsored ops today (fork-only shortcut, ~1,500 ops).
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [sarraf.address, 7n]));
  await bundler("debug_bundler_setBundlingMode", ["manual"]);
  const before = await rep();
  let dropped = 0;
  for (let r = 0; r < rounds; r++) {
    const members = await freshSybils(k, `q${r}`);
    const day = BigInt((await pub.getBlock()).timestamp) / 86400n;
    await anvil("anvil_setStorageAt", [dep.paymaster, slot, pad(numberToHex(day | ((limit - 1n) << 64n)), { size: 32 })]);
    await anvil("evm_mine", []);
    const hashes = [];
    for (const m of members) hashes.push(await send(await signedOp(m, harmlessCall())));
    await bundler("debug_bundler_sendBundleNow", []).catch((e) => console.log(`   sendBundleNow: ${e.message}`));
    await settle(3000);
    let inc = 0;
    for (const h of hashes) if (await receipt(h)) inc++;
    dropped += hashes.length - inc;
    if (r === 0 || r === rounds - 1) console.log(`   round ${r + 1}: included ${inc}/${hashes.length}, mempool ${await mempoolSize()}, ${fmt(await rep())}`);
  }
  await anvil("anvil_setStorageAt", [dep.paymaster, slot, pad("0x0", { size: 32 })]); // budget back, for the honest check
  await bundler("debug_bundler_setBundlingMode", ["auto"]);
  record("quota", before, await rep(), `(${dropped} ops dropped by filterOps)`);
}

async function scenarioRecoveryCancel(k, rounds) {
  console.log(`== recovery-cancel: ${k} REMOVED members' sponsored vetoes x ${rounds} rounds; the sarraf cancels its own request before bundling`);
  await bundler("debug_bundler_setBundlingMode", ["manual"]);
  const before = await rep();
  let sent = 0;
  for (let r = 0; r < rounds; r++) {
    const members = await freshSybils(k, `rc${r}`);
    for (const m of members) { // opt-in: the account's own call (owner EOA pays)
      await anvil("anvil_setBalance", [m.owner.address, "0x8AC7230489E80000"]);
      const ow = createWalletClient({ account: m.owner, chain, transport: http(RPC) });
      await tx(ow, { address: m.account.address, abi: parseAbi(["function execute(address,uint256,bytes)"]), functionName: "execute",
        args: [dep.recoveryModule, 0n, encodeFunctionData({ abi: REC, functionName: "setRecoverer", args: [sarraf.address] })] });
      await tx(sw, { address: dep.recoveryModule, abi: REC, functionName: "initiate", args: [m.account.address, keccak256(toHex(`x${r}`)), keccak256(toHex(`y${r}`))] });
      await tx(sw, { address: dep.memberRegistry, abi: REG, functionName: "removeMember", args: [m.account.address] });
    }
    for (const m of members) {
      const veto = [{ to: dep.recoveryModule, data: encodeFunctionData({ abi: REC, functionName: "cancel", args: [m.account.address] }) }];
      try { await send(await signedOp(m, veto)); sent++; } catch (e) { console.log(`   veto refused: ${e.message.slice(0, 120)}`); }
    }
    for (const m of members) await tx(sw, { address: dep.recoveryModule, abi: REC, functionName: "cancel", args: [m.account.address] });
    await bundler("debug_bundler_sendBundleNow", []).catch(() => {});
    if (r === 0 || r === rounds - 1) console.log(`   round ${r + 1}: ${fmt(await rep())}`);
  }
  await bundler("debug_bundler_setBundlingMode", ["auto"]);
  record("recovery-cancel", before, await rep(), `(${sent} vetoes flipped after 1st validation)`);
}

// Mempool starvation: ops that fail Alto's 2nd validation are put back in the
// mempool (mempool.js shouldSkip's catch returns no removeOutstanding, and
// process() re-adds every skipped op), and the outstanding queue pops the
// LOWEST maxFeePerGas first (store/outstanding/memory.js). Ten cheap,
// flipped ops therefore fill every popped batch (mempool-pop-batch-size 10)
// forever: no bundle is built again, for anybody. Safe mode only: unsafe mode
// skips the 2nd validation (mempool.js shouldSkip), and filterOps drops them.
async function scenarioStarvation(k, bystander) {
  console.log(`== starvation: ${k} low-fee Sybil ops flipped after the 1st validation, then an honest op (auto bundling)`);
  await bundler("debug_bundler_setBundlingMode", ["auto"]);
  const before = await rep();
  await bundler("debug_bundler_setBundlingMode", ["manual"]); // let them all in first
  const members = await freshSybils(k, "starve");
  const base = (await pub.getBlock()).baseFeePerGas;
  let accepted = 0;
  for (const m of members) {
    for (const mult of [100n, 105n, 110n, 125n, 150n]) {
      const f = { maxFeePerGas: (base * mult) / 100n + 1_000_000n, maxPriorityFeePerGas: 1_000_000n };
      try { await send(await signedOp(m, harmlessCall(), f)); accepted++; if (accepted === 1) console.log(`   lowest fee Alto accepts: ${mult}% of base`); break; }
      catch (e) { if (mult === 150n) console.log(`   refused: ${e.message.slice(0, 100)}`); }
    }
  }
  await sarrafTxs(members.map((m) => ({ address: dep.memberRegistry, abi: REG, functionName: "removeMember", args: [m.account.address] })));
  await bundler("debug_bundler_setBundlingMode", ["auto"]);
  const h = await send(await signedOp(bystander, harmlessCall())); // the app's normal fees (2x base)
  let ok = false;
  for (let i = 0; i < 90 && !ok; i++) { ok = !!(await receipt(h)); if (!ok) await sleep(1000); }
  const line = ok ? "honest op INCLUDED" : "honest op NOT included after 90 s: bundler starved";
  console.log(`   ${line}; mempool ${await mempoolSize()} ops`);
  record("starvation", before, await rep(), `(${accepted} flipped low-fee ops; ${line})`);
}

async function scenarioErc1271Owner(rounds) {
  console.log(`== erc1271-owner: a stranger's self-paid CSW, owner = a contract valid only at even timestamps, x ${rounds}`);
  // runtime: isValidSignature → magic iff block.timestamp is even
  const rt = "42600116601757631626ba7e60e01b60005260206000f35b60206000f3";
  const len = (rt.length / 2).toString(16).padStart(2, "0");
  const ownerC = (await pub.waitForTransactionReceipt({ hash: await dw.sendTransaction({ data: `0x60${len}600c60003960${len}6000f3${rt}` }) })).contractAddress;
  const owners = [encodeAbiParameters([{ type: "address" }], [ownerC])];
  const salt = BigInt(Date.now());
  const FA = parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)"]);
  const sender = await pub.readContract({ address: CB_FACTORY, abi: FA, functionName: "getAddress", args: [owners, salt] });
  const initCode = CB_FACTORY + encodeFunctionData({ abi: FACTORY, functionName: "createAccount", args: [owners, salt] }).slice(2);
  await pub.waitForTransactionReceipt({ hash: await dw.sendTransaction({ to: sender, value: 2n * 10n ** 18n }) });
  const signature = encodeAbiParameters([{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }], [{ ownerIndex: 0n, signatureData: "0x" }]);
  const callData = encodeFunctionData({ abi: parseAbi(["function execute(address,uint256,bytes)"]), functionName: "execute", args: [deployer.address, 0n, "0x"] });
  let accepted = 0, refusedByGuard = 0, reverted = 0;
  for (let i = 0; i < rounds; i++) {
    const deployed = (await pub.getCode({ address: sender })) ?? "0x";
    const nonce = await pub.readContract({ address: EP, abi: parseAbi(["function getNonce(address,uint192) view returns (uint256)"]), functionName: "getNonce", args: [sender, 0n] });
    const f = await fees();
    const op = { sender, nonce: numberToHex(nonce), initCode: deployed !== "0x" ? "0x" : initCode, callData, callGasLimit: numberToHex(80_000),
      verificationGasLimit: numberToHex(700_000), preVerificationGas: numberToHex(120_000), maxFeePerGas: numberToHex(f.maxFeePerGas),
      maxPriorityFeePerGas: numberToHex(f.maxPriorityFeePerGas), paymasterAndData: "0x", signature };
    let h;
    try { h = await bundler("eth_sendUserOperation", [op, EP]); } catch (e) {
      if (/on this bundler/.test(e.message)) refusedByGuard++;
      else console.log(`   round ${i}: refused by Alto: ${e.message.slice(0, 100)}`);
      await sleep(400);
      continue;
    }
    accepted++;
    for (let k = 0; k < 20; k++) {
      await sleep(500);
      const st = await bundler("pimlico_getUserOperationStatus", [h]).catch(() => null);
      if (st && !["not_submitted", "submitted", "queued"].includes(st.status)) {
        if (st.status === "failed" && st.transactionHash) {
          const rc = await pub.getTransactionReceipt({ hash: st.transactionHash }).catch(() => null);
          if (rc && rc.status !== "success") reverted++;
        }
        break;
      }
    }
  }
  erc1271Accepted = accepted;
  erc1271Unguarded = rounds - refusedByGuard;
  const line = `${accepted} accepted, ${refusedByGuard} refused by the guard, ${reverted} of OUR bundles reverted on-chain`;
  console.log(`   ${line}`);
  results.push(`erc1271-owner: ${line}`);
}
let erc1271Accepted = 0;
let erc1271Unguarded = 0;

// --- rc3: bundler-guard's per-sender penalty + executor breaker ------------
// GUARD_STATE = the guard's state file; GUARD_RESTART = a script that restarts
// the guard ("fresh" = with an empty state file, else keeping it).
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
const GUARD_STATE = process.env.GUARD_STATE;
const guardState = () => { try { return JSON.parse(readFileSync(GUARD_STATE, "utf8")); } catch { return {}; } };
// Penalties are held per signing key since verify/v1-rc3-guard ("0xsender#ownerIndex"); a plain "0xsender" entry also counts.
const penalised = (a) => Object.entries(guardState().senders ?? {})
  .some(([k, e]) => (k === a.toLowerCase() || k.startsWith(`${a.toLowerCase()}#`)) && (e?.until ?? 0) > Date.now());
async function restartGuard(mode = "keep") {
  execFileSync(process.env.GUARD_RESTART, [mode], { stdio: "ignore" });
  for (let i = 0; i < 40; i++) { if (await rpc(BUNDLER, "eth_chainId").catch(() => null)) return; await sleep(250); }
  throw new Error("the guard did not come back");
}
async function waitFor(fn, ms = 20_000) { for (let t = 0; t < ms; t += 500) { if (await fn()) return true; await sleep(500); } return false; }
const EP_NONCE = parseAbi(["function incrementNonce(uint192 key)"]);
const EXEC = parseAbi(["function execute(address target, uint256 value, bytes data)"]);
/** A stranger's SELF-PAID op (no paymaster), estimated and signed through the guard. */
async function selfPaidOp(m) {
  const bc = createBundlerClient({ account: m.account, client: pub, transport: http(BUNDLER) });
  const op = await bc.prepareUserOperation({ account: m.account, calls: [{ to: deployer.address, value: 0n, data: "0x" }], ...(await fees()) });
  op.signature = await m.account.signUserOperation(op);
  return op;
}
async function trySend(op) { try { return { hash: await send(op) }; } catch (e) { return { refused: e.message }; } }
/** The flip lands in the bundle's block, ahead of it (as same-block); `flip` sends it with a high tip. */
async function sameBlock(flip) {
  await pauseMining();
  await flip({ maxFeePerGas: 1_000n * 10n ** 9n, maxPriorityFeePerGas: 100n * 10n ** 9n });
  await bundler("debug_bundler_sendBundleNow", []).catch((e) => console.log(`   sendBundleNow: ${e.message}`));
  let bundleTx;
  for (let i = 0; i < 40 && !bundleTx; i++) {
    bundleTx = (await pendingTxs()).find((t) => t.to?.toLowerCase() === EP.toLowerCase());
    if (!bundleTx) await sleep(250);
  }
  await anvil("evm_mine", []);
  await resumeMining();
  if (!bundleTx) return "no bundle";
  return (await pub.waitForTransactionReceipt({ hash: bundleTx.hash })).status;
}
const checks = [];
const check = (ok, what) => { checks.push([ok, what]); console.log(`   ${ok ? "✓" : "✗"} ${what}`); };

async function scenarioPenaltyBreaker(rounds, bystander) {
  console.log(`== penalty-breaker: bundler-guard's per-sender penalty and executor breaker (fresh guard state)`);
  await restartGuard("fresh");
  await bundler("debug_bundler_setBundlingMode", ["manual"]);
  // (a) AA10 grief: a stranger's counterfactual account is deployed by SOMEONE ELSE in
  //     the bundle's block. The victim's op fails on-chain, but not by its own doing.
  const vOwner = privateKeyToAccount(keccak256(toHex(`repro-victim-${Date.now()}`)));
  const victim = { account: await toCoinbaseSmartAccount({ client: pub, owners: [vOwner], version: "1.1" }), owner: vOwner };
  await pub.waitForTransactionReceipt({ hash: await dw.sendTransaction({ to: victim.account.address, value: 2n * 10n ** 18n }) });
  const vOp = await selfPaidOp(victim);
  const vs = await trySend(vOp);
  check(!!vs.hash, `victim's counterfactual self-paid op accepted (${vs.refused ?? "ok"})`);
  const ownersBytes = [encodeAbiParameters([{ type: "address" }], [vOwner.address])];
  const st = await sameBlock((f) => dw.writeContract({ address: CB_FACTORY, abi: FACTORY, functionName: "createAccount", args: [ownersBytes, 0n], gas: 400_000n, ...f }));
  console.log(`   AA10 grief: the bundle ${st}`);
  await sleep(8000); // Alto re-filters the reverted bundle; the guard polls and re-validates
  check(!penalised(victim.account.address), "AA10 victim NOT penalised (someone else deployed its account)");
  const v2 = await trySend(await selfPaidOp(victim));
  check(!!v2.hash, `victim's retry (deployed account now) accepted${v2.refused ? `: ${v2.refused.slice(0, 80)}` : ""}`);
  await bundler("debug_bundler_sendBundleNow", []).catch(() => {});
  check(await waitFor(async () => !!(v2.hash && (await receipt(v2.hash)))), "victim's retry included (the victim is now a known sender)");

  // (b) the sender flips ITS OWN validation in the bundle's block (owner bumps the
  //     EntryPoint nonce directly, for the op's own 2D nonce key: viem's CSW picks a
//     time-based key): AA25, attributable. A sponsored bystander rides along.
  let reverted = st === "reverted" ? 1 : 0;
  const culprits = [];
  for (let r = 0; r < rounds; r++) {
    const s = await newAccount(`culprit${r}`);
    await anvil("anvil_setBalance", [s.account.address, "0x1BC16D674EC80000"]);
    await anvil("anvil_setBalance", [s.owner.address, "0x8AC7230489E80000"]);
    const cop = await selfPaidOp(s);
    const sent = await trySend(cop);
    const bh = await send(await signedOp(bystander, harmlessCall()));
    if (!sent.hash) { check(false, `round ${r + 1}: culprit op refused before the flip: ${sent.refused.slice(0, 100)}`); continue; }
    const ow = createWalletClient({ account: s.owner, chain, transport: http(RPC) });
    const res = await sameBlock((f) => ow.writeContract({ address: s.account.address, abi: EXEC, functionName: "execute",
      args: [EP, 0n, encodeFunctionData({ abi: EP_NONCE, functionName: "incrementNonce", args: [BigInt(cop.nonce) >> 64n] })], gas: 200_000n, ...f }));
    if (res === "reverted") reverted++;
    culprits.push(s);
    const hit = await waitFor(async () => penalised(s.account.address));
    await bundler("debug_bundler_sendBundleNow", []).catch(() => {});
    const inc = await waitFor(async () => !!(await receipt(bh)), 15_000);
    console.log(`   round ${r + 1}: bundle ${res}; culprit penalised ${hit}; bystander included ${inc}`);
    check(hit && inc && !penalised(bystander.account.address), `round ${r + 1}: culprit penalised, sponsored bystander included and NOT penalised`);
    const again = await trySend(await selfPaidOp(s));
    check(/paused on this bundler/.test(again.refused ?? ""), `round ${r + 1}: culprit's next send refused (${(again.refused ?? "ACCEPTED").slice(0, 70)})`);
  }
  // (c) breaker: >= 5 reverted bundles in 30 min (the AA10 grief + the rounds).
  const g = guardState();
  const recent = (g.reverts ?? []).filter((x) => x.t > Date.now() - 30 * 60_000).length;
  console.log(`   reverted bundles: ${reverted} on-chain, ${recent} in the guard's breaker window`);
  check(recent >= 5, `breaker window holds ${recent} reverts (>= 5)`);
  const stranger = await newAccount("stranger");
  await anvil("anvil_setBalance", [stranger.account.address, "0x1BC16D674EC80000"]);
  const sr = await trySend(await selfPaidOp(stranger));
  check(/protective mode/.test(sr.refused ?? ""), `breaker open: a first-time self-paid stranger is refused (${(sr.refused ?? "ACCEPTED").slice(0, 60)})`);
  const known = await trySend(await selfPaidOp(victim));
  check(!!known.hash, `breaker open: a known sender's self-paid op is accepted${known.refused ? `: ${known.refused.slice(0, 80)}` : ""}`);
  const sp = await trySend(await signedOp(bystander, harmlessCall()));
  await bundler("debug_bundler_sendBundleNow", []).catch(() => {});
  check(!!sp.hash && (await waitFor(async () => !!(await receipt(sp.hash)), 15_000)), "breaker open: a sponsored member op is accepted and included");
  // (d) the state survives a guard restart, owner-only.
  const mode = existsSync(GUARD_STATE) ? (statSync(GUARD_STATE).mode & 0o777).toString(8) : "missing";
  check(mode === "600", `guard state file mode ${mode}`);
  await restartGuard("keep");
  const after = culprits.length ? await trySend(await selfPaidOp(culprits[0])) : { refused: "" };
  check(/paused on this bundler/.test(after.refused ?? ""), "after a guard restart: the first culprit is still refused");
  const sr2 = await trySend(await selfPaidOp(stranger));
  check(/protective mode/.test(sr2.refused ?? ""), "after a guard restart: the breaker is still open");
  await bundler("debug_bundler_setBundlingMode", ["auto"]);
  // (e) verify/v1-rc3-guard: slot squatting. A member whose account has a passkey owner (the
  //     guard leaves passkey signatures to Alto) is named by a stranger's junk-signature ops
  //     from 5 other client IPs (~90 calls/s, under the global 6000/min). Before the fix their
  //     pending requests held the member's 4 in-flight slots and refused the member's sends.
  const sqOwner = privateKeyToAccount(keccak256(toHex(`repro-squat-${Date.now()}`)));
  const sqOwners = [encodeAbiParameters([{ type: "address" }], [sqOwner.address]), keccak256(toHex("sq-x")) + keccak256(toHex("sq-y")).slice(2)];
  const FA = parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)"]);
  const sqAddr = await pub.readContract({ address: CB_FACTORY, abi: FA, functionName: "getAddress", args: [sqOwners, 0n] });
  await pub.waitForTransactionReceipt({ hash: await dw.writeContract({ address: CB_FACTORY, abi: FACTORY, functionName: "createAccount", args: [sqOwners, 0n], gas: 600_000n, ...HARNESS_FEES }) });
  const member = { account: await toCoinbaseSmartAccount({ client: pub, owners: [sqOwner], version: "1.1", address: sqAddr }), owner: sqOwner };
  await sarrafTxs([{ address: dep.memberRegistry, abi: REG, functionName: "addMember", args: [sqAddr] }]);
  const WRAP = [{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }];
  const junk = { ...formatUserOperationRequest(await signedOp(member, harmlessCall())),
    signature: encodeAbiParameters(WRAP, [{ ownerIndex: 1n, signatureData: `0x${"00".repeat(400)}` }]) };
  let stop = false, junkSent = 0;
  const squat = async (w) => {
    while (!stop) {
      const t0 = Date.now();
      await fetch(BUNDLER, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": `6.6.6.${w}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [junk, EP] }) }).catch(() => null);
      junkSent++;
      await sleep(Math.max(0, 1000 / 18 - (Date.now() - t0))); // ~18/s per IP: under BUNDLER_RATE_PER_MIN_IP (1200/min)
    }
  };
  const squatters = Array.from({ length: 5 }, (_, w) => squat(w));
  await sleep(500);
  let squatted = 0, honestIn = 0;
  for (let i = 0; i < 6; i++) {
    const r = await trySend(await signedOp(member, harmlessCall()));
    if (/too many pending/.test(r.refused ?? "")) squatted++;
    else if (r.hash && (await waitFor(async () => !!(await receipt(r.hash)), 15_000))) honestIn++;
  }
  stop = true;
  await Promise.all(squatters);
  console.log(`   slot squat: ${junkSent} junk ops from 5 IPs; the member's 6 sends: ${squatted} refused "too many pending", ${honestIn} included`);
  check(squatted === 0 && honestIn === 6, `slot squat: a stranger's junk ops naming a member do not block the member's sends (${squatted} refused)`);
  check(!penalised(sqAddr), "slot squat: the member is not penalised");
  const bad = checks.filter(([ok]) => !ok).length;
  penaltyOk = bad === 0;
  results.push(`penalty-breaker: ${checks.length - bad}/${checks.length} checks passed; ${culprits.length} culprits penalised by AA25, AA10 victim spared, bystander never penalised, breaker at ${recent} reverts`);
}
let penaltyOk = null;

// rc4 flood: attacker client IPs flood ALL THREE lanes of the guard (read: status polls of
// random hashes and entry points; known: junk-signature sponsored ops NAMING the honest
// member; send: strangers' first ops; the guard refuses both junk sends itself after its
// chain reads: a passkey junk signature would reach Alto's simulation instead, which on
// this fork's single anvil, not on a paid RPC, is the bottleneck: that is lane SIZING)
// at ~18 calls/s each, just under BUNDLER_RATE_PER_MIN_IP, i.e. far over every lane's
// budget. Phase 1: 64 IPs of ONE /24. Phase 2: 32 IPs, each in its own /24 (rc3's single
// 6000/min bucket fell to ~5). Meanwhile an honest member runs whole payments from its
// own IP exactly as the app does (estimate, send, receipt polling every second, no
// retries), one payment every PAY_EVERY_S (6) seconds, a very busy member: not one of its
// calls may be refused, and every op must be included.
const FLOOD_SECONDS = Number(process.env.FLOOD_SECONDS ?? 40);
const PAY_EVERY_S = Number(process.env.PAY_EVERY_S ?? 6);
let floodOk = null;
async function scenarioFlood() {
  console.log(`== flood: N attacker IPs (one /24, then spread over /24s) vs an honest member's payments (fresh guard state)`);
  await restartGuard("fresh");
  const c0 = checks.length;
  const hOwner = privateKeyToAccount(keccak256(toHex(`repro-flood-${Date.now()}`)));
  // owner #0 the member's key (the attackers' junk signatures name it), owner #1 a passkey
  const hOwners = [encodeAbiParameters([{ type: "address" }], [hOwner.address]), keccak256(toHex("fl-x")) + keccak256(toHex("fl-y")).slice(2)];
  const FA = parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)"]);
  const hAddr = await pub.readContract({ address: CB_FACTORY, abi: FA, functionName: "getAddress", args: [hOwners, 0n] });
  await pub.waitForTransactionReceipt({ hash: await dw.writeContract({ address: CB_FACTORY, abi: FACTORY, functionName: "createAccount", args: [hOwners, 0n], gas: 600_000n, ...HARNESS_FEES }) });
  const member = { account: await toCoinbaseSmartAccount({ client: pub, owners: [hOwner], version: "1.1", address: hAddr }), owner: hOwner };
  await sarrafTxs([{ address: dep.memberRegistry, abi: REG, functionName: "addMember", args: [hAddr] }]);
  const HONEST_IP = "198.51.100.7";
  const tally = { calls: 0, refused: 0, errors: [] };
  const bc = createBundlerClient({ account: member.account, client: pub, transport: http(BUNDLER, {
    // No retries (a 429 must show); 30 s timeout: the fork's single anvil, not the guard, is slow under this load.
    retryCount: 0, timeout: 30_000, fetchOptions: { headers: { "x-real-ip": HONEST_IP } },
    onFetchResponse: (r) => { tally.calls++; if (r.status === 429) tally.refused++; },
  }) });
  /** One payment as the app makes it (sdk sponsor.ts): estimate unsponsored, sponsor, sign, send, poll. */
  const pay = async () => {
    try {
      const f = await fees();
      // Nonce key 0, not viem's time-based key: a fresh 2D-nonce slot makes the FORK's anvil fetch
      // EntryPoint storage from forno, which fails under this load ("failed to get storage").
      const nonce = await pub.readContract({ address: EP, abi: parseAbi(["function getNonce(address,uint192) view returns (uint256)"]), functionName: "getNonce", args: [hAddr, 0n] });
      const draft = await bc.prepareUserOperation({ account: member.account, calls: harmlessCall(), paymasterAndData: "0x", nonce, ...f, parameters: ["factory", "fees", "signature"] });
      const est = await bc.estimateUserOperationGas({ ...draft, account: member.account, paymasterAndData: "0x", stateOverride: [{ address: hAddr, balance: 10n ** 18n }] });
      est.callGasLimit = est.callGasLimit < 120_000n ? 120_000n : est.callGasLimit;
      const op = { ...draft, ...est, ...sponsoredGasFields({ ...est }, f, dep.paymaster, caps, await operationEnd(pub)) };
      op.signature = await member.account.signUserOperation(op);
      const h = await bc.request({ method: "eth_sendUserOperation", params: [formatUserOperationRequest(op), EP] });
      for (let i = 0; i < 60; i++) {
        if (await bc.request({ method: "eth_getUserOperationReceipt", params: [h] })) return true;
        await sleep(1000);
      }
      tally.errors.push(`op ${h.slice(0, 10)}… not included in 60 s`);
    } catch (e) {
      tally.errors.push(String(e?.shortMessage ?? e?.message).slice(0, 120));
    }
    return false;
  };
  check(await pay(), "flood: the member's first payment (before any flood) included: it is now a known sender");
  const knownOp = { ...formatUserOperationRequest(await signedOp(member, harmlessCall())) };
  knownOp.signature = encodeAbiParameters([{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }],
    [{ ownerIndex: 0n, signatureData: `0x${"22".repeat(64)}1c` }]);
  const sOwner = privateKeyToAccount(keccak256(toHex("flood-stranger")));
  const sInit = CB_FACTORY + encodeFunctionData({ abi: FACTORY, functionName: "createAccount", args: [[encodeAbiParameters([{ type: "address" }], [sOwner.address])], 0n] }).slice(2);
  const strangerOp = { ...knownOp, sender: await pub.readContract({ address: CB_FACTORY, abi: FA, functionName: "getAddress", args: [[encodeAbiParameters([{ type: "address" }], [sOwner.address])], 0n] }),
    initCode: sInit, signature: encodeAbiParameters([{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }],
      [{ ownerIndex: 0n, signatureData: `0x${"11".repeat(64)}1b` }]) };
  const bodies = [
    // Read-lane calls Alto answers from memory: receipt / byHash polls of random hashes spend the
    // lane the same way, but each costs an eth_getLogs that this fork's anvil passes on to forno,
    // whose own rate limit (429) then stalls the whole fork. Their cost in production is SIZING.
    () => ({ method: "pimlico_getUserOperationStatus", params: [keccak256(toHex(String(Math.random())))] }),
    () => ({ method: "eth_supportedEntryPoints", params: [] }),
    () => ({ method: "eth_sendUserOperation", params: [knownOp, EP] }),
    () => ({ method: "eth_sendUserOperation", params: [strangerOp, EP] }),
  ];
  const phase = async (name, ips) => {
    let stop = false;
    const atk = { sent: 0, limited: 0 };
    const flood = async (ip, w) => {
      for (let i = w; !stop; i++) {
        const t0 = Date.now();
        const r = await fetch(BUNDLER, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...bodies[i % bodies.length]() }) }).catch(() => null);
        atk.sent++;
        if (r?.status === 429) atk.limited++;
        await r?.arrayBuffer().catch(() => null);
        await sleep(Math.max(0, 1000 / 18 - (Date.now() - t0)));
      }
    };
    const workers = ips.map((ip, w) => flood(ip, w));
    await sleep(3000); // the lanes are contended before the member starts
    const before = { ...tally, errors: tally.errors.length };
    let paid = 0, tried = 0;
    const end = Date.now() + FLOOD_SECONDS * 1000;
    while (Date.now() < end) {
      const t0 = Date.now();
      tried++;
      if (await pay()) paid++;
      await sleep(Math.max(0, t0 + PAY_EVERY_S * 1000 - Date.now()));
    }
    stop = true;
    await Promise.all(workers);
    const calls = tally.calls - before.calls, refused = tally.refused - before.refused;
    const subnets = new Set(ips.map((ip) => ip.split(".").slice(0, 3).join("."))).size;
    console.log(`   ${name}: ${ips.length} attacker IPs in ${subnets} /24(s) sent ${atk.sent} calls in ${FLOOD_SECONDS + 3} s, ${atk.limited} refused 429; ` +
      `the member: ${paid}/${tried} payments included, ${calls} calls, ${refused} refused`);
    for (const e of tally.errors.slice(before.errors)) console.log(`     member error: ${e}`);
    check(atk.limited > atk.sent / 3, `${name}: the flood was over the lanes' budgets (${atk.limited}/${atk.sent} attacker calls refused)`);
    check(refused === 0 && paid === tried && paid >= 2, `${name}: the honest member was never refused (${refused}/${calls} calls) and all ${tried} payments were included`);
    return { name, ips: ips.length, subnets, sent: atk.sent, limited: atk.limited, paid, tried, calls, refused };
  };
  const one = await phase("one /24", Array.from({ length: 64 }, (_, i) => `203.0.113.${i + 1}`));
  const spread = await phase("spread", Array.from({ length: 32 }, (_, i) => `100.${64 + i}.${(i * 7) % 250}.9`));
  check(!penalised(hAddr), "flood: the member is not penalised");
  floodOk = checks.slice(c0).every(([ok]) => ok);
  results.push(`flood: ${[one, spread].map((p) => `${p.name} (${p.ips} IPs / ${p.subnets} /24s, ${p.limited}/${p.sent} attacker calls refused): member ${p.paid}/${p.tried} payments included, ${p.refused}/${p.calls} calls refused`).join("; ")}`);
}

// ==========================================================================
const want = new Set(process.argv.slice(2));
const on = (s) => want.size === 0 || want.has(s);
const K = Number(process.env.SYBILS ?? 10);
const ROUNDS = Number(process.env.ROUNDS ?? 12);
console.log(`paymaster ${dep.paymaster}; ${K} Sybil members; ${ROUNDS} rounds per scenario`);
console.log(`stake status (Alto): ${JSON.stringify(await bundler("debug_bundler_getStakeStatus", [dep.paymaster, EP]).catch((e) => e.message), (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
const bystander = await newAccount("bystander");
await addMembers([bystander]);
if (!(await honestBaseline([bystander]))) {
  console.log("== SUMMARY\n   Alto rejects EVERY sponsored v0.6 op in safe mode (no reputation is touched): see ALTO_V06_TRACER_FIX in reputation-repro.sh");
  process.exit(process.env.REQUIRE_HONEST === "1" ? 1 : 0);
}
estCache = undefined;
if (on("second-validation")) await scenarioSecondValidation(K, ROUNDS);
if (on("same-block")) await scenarioSameBlock(K, ROUNDS, bystander);
if (on("quota")) await scenarioQuota(K, ROUNDS);
if (want.has("starvation")) await scenarioStarvation(Number(process.env.STARVE ?? 12), bystander); // opt-in only: it wedges the bundler
if (on("recovery-cancel")) await scenarioRecoveryCancel(3, Math.min(ROUNDS, 4));
// The attacks above open the guard's breaker (same-block reverts 12 bundles):
// the guard-policy scenarios start from a fresh guard state.
const GUARDED = !!(process.env.GUARD_RESTART && GUARD_STATE);
if (on("erc1271-owner") || process.env.REQUIRE_HONEST === "1") {
  if (GUARDED) {
    const g = guardState();
    console.log(`== guard after the attacks: ${Object.keys(g.senders ?? {}).length} sender(s) penalised, ${(g.reverts ?? []).length} reverted bundle(s) seen`);
    await restartGuard("fresh");
  }
  await scenarioErc1271Owner(Math.min(ROUNDS, 8));
}
if (GUARDED && (on("penalty-breaker") || process.env.REQUIRE_HONEST === "1")) await scenarioPenaltyBreaker(4, bystander);
if (GUARDED && (on("flood") || process.env.REQUIRE_HONEST === "1")) await scenarioFlood();
// Can honest users still get sponsored afterwards?
let after = "n/a";
try {
  const h = await send(await signedOp(bystander, harmlessCall()));
  for (let i = 0; i < 40 && !(await receipt(h)); i++) await sleep(500);
  after = (await receipt(h)) ? "sponsored + included" : "accepted but NOT included";
} catch (e) { after = `REFUSED: ${e.message.slice(0, 160)}`; }
console.log(`== honest op after the attacks: ${after}`);
console.log("== SUMMARY");
for (const l of results) console.log(`   ${l}`);
console.log(`   final ${fmt(await rep())}; honest op afterwards: ${after}`);
if (process.env.REQUIRE_HONEST === "1") {
  // Every ERC-1271-owner op must be refused by the GUARD (Alto alone accepts
  // the ones simulated at an even timestamp, then reverts our bundle).
  const ok = after === "sponsored + included" && erc1271Accepted === 0 && erc1271Unguarded === 0 && penaltyOk === true && floodOk === true;
  console.log(ok ? "REPUTATION GATE OK: an honest op is still sponsored and included after the attacks, the guard refused every ERC-1271-owner op, its penalty/breaker checks passed, and no flood refused the honest member"
    : `REPUTATION GATE FAILED${erc1271Unguarded ? ` (${erc1271Unguarded} ERC-1271-owner op(s) not refused by the guard, ${erc1271Accepted} accepted)` : ""}` +
      `${penaltyOk !== true ? ` (penalty-breaker: ${penaltyOk === null ? "not run" : "checks failed"})` : ""}` +
      `${floodOk !== true ? ` (flood: ${floodOk === null ? "not run" : "checks failed"})` : ""}`);
  process.exit(ok ? 0 : 1);
}
process.exit(0);
