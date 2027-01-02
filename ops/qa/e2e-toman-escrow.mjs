#!/usr/bin/env node
// e2e-toman-escrow.mjs: the toman escrow's SPONSORED steps through the public
// bundler path (root caddy → /_bundler → bundler-guard → Alto), on an anvil
// FORK of Celo mainnet. FORK ONLY: it impersonates, sets balances and warps.
// ops/prod/dress-rehearsal.sh runs it (step 8c) against its production stack:
//
//   E2E_RPC=http://127.0.0.1:<APORT> E2E_DEPLOYMENT=$T/prod/deployments/42220.json \
//   E2E_BUNDLER=https://localhost:<ROOT_PORT>/_bundler/rpc NODE_EXTRA_CA_CERTS=… \
//     services/indexer/node_modules/.bin/tsx ops/qa/e2e-toman-escrow.mjs
//
// A certified sarraf (a Coinbase Smart Wallet, real Tether) buys toman for its own
// hawala from a member (flow 4, two parts). The customer's ops are Coinbase
// Smart Wallets with an ECDSA owner, sent and sponsored exactly as the app
// sends them (packages/sdk sponsor.ts):
//   1. markSent part 0 while a member: the ordinary path, the sarraf's tank pays;
//   2. the sarraf removes the customer; markSent part 1, dispute, drawJudges
//      and payOut are then sponsored through the StepRouter (the deal's
//      sarraf pays), each included on chain;
//   3. the sarraf gives way on the disputed part: the customer holds it all
//      and the escrow holds nothing of the tranche.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const {
  createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, encodeAbiParameters, defineChain,
  keccak256, toHex, decodeEventLog,
} = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const { toCoinbaseSmartAccount, createBundlerClient, formatUserOperationRequest } = require("viem/account-abstraction");
const { operationEnd, sponsoredGasFields, readPaymasterCaps } = await import("../../packages/sdk/src/sponsor.ts");

const RPC = process.env.E2E_RPC, BUNDLER = process.env.E2E_BUNDLER, DEP_FILE = process.env.E2E_DEPLOYMENT;
if (!RPC || !BUNDLER || !DEP_FILE) throw new Error("usage: E2E_RPC=… E2E_BUNDLER=… E2E_DEPLOYMENT=… e2e-toman-escrow.mjs");
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(RPC)) throw new Error("E2E_RPC must be a local anvil fork");
const dep = JSON.parse(readFileSync(DEP_FILE, "utf8"));
const EP = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";
const CB_FACTORY = "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842";
const MESH = "0xf10e161027410128e63e75d0200fb6d34b2db243"; // real Celo USDT liquidity
// The sarraf is a Coinbase Smart Wallet whose owner is a throwaway key (it
// must hold 5,000+ hawala, which needs recovery words, which needs an
// account with owners); the owner drives it directly through execute().
const SARRAF_OWNER_KEY = keccak256(toHex(`toman-e2e-sarraf-${Date.now()}`));

const chain = defineChain({ id: 42220, name: "celo-fork", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 250 });
const sOwner = privateKeyToAccount(SARRAF_OWNER_KEY);
const sw = createWalletClient({ account: sOwner, chain, transport: http(RPC) });
const sAccount = await toCoinbaseSmartAccount({ client: pub, owners: [sOwner], version: "1.1" });
const sarraf = { address: sAccount.address };
const caps = await readPaymasterCaps(pub, dep.paymaster);
const ok = (s) => console.log(`  ✓ ${s}`);
const fail = (s) => { console.log(`  ✗ ${s}`); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const A = parseAbi([
  "function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)",
  "function deposit(uint256)", "function evaluate()", "function isCertified(address) view returns (bool)",
  "function depositFor(address) payable", "function tankOf(address) view returns (uint256)",
  "function addMember(address)", "function removeMember(address)",
  "function safeTransferFrom(address,address,uint256,uint256,bytes)", "function balanceOf(address,uint256) view returns (uint256)",
  "function createAccount(bytes[] owners, uint256 nonce) payable returns (address)",
  "function dealCount() view returns (uint256)", "function confirm(uint256,uint256)",
  "function markSent(uint256,uint256,bytes32,bytes32)", "function dispute(uint256,uint256,uint8,bytes32)",
  "function drawJudges(uint256,uint256)", "function payOut(uint256)",
  "function partOf(uint256,uint256) view returns ((uint256 amount,uint256 toPayee,address payer,address confirmer,address payee,uint8 state,uint64 since,uint64 disputedAt,uint8 reason,uint64 drawBlock,address judge1,address judge2,address refusedByPayer,address refusedByConfirmer))",
  "event Sponsored(address indexed account, address indexed payer, uint256 cost)",
  "function execute(address target, uint256 value, bytes data) payable",
  "function stepTries(bytes32) view returns (uint256)",
  "function setBackupKey(uint8 kind, address key, bytes proof)", "function backupDigest(address,uint8) view returns (bytes32)",
]);
const UOE = parseAbi(["event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)"]);
async function anvil(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}
// The rehearsal pins the NEXT block's base fee to Celo's 200 gwei; a block
// mined by a warp can show less, and viem's estimate from it would be refused.
const FEES = { maxFeePerGas: 1_000_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
const direct = async (args) => {
  if (process.env.E2E_VERBOSE) console.log(`    · ${args.functionName} ${args.address}`);
  const hash = await sw.writeContract({ ...args, abi: A, ...FEES });
  if (process.env.E2E_VERBOSE) console.log(`      ${hash}`);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") fail(`${args.functionName} reverted`);
  return r;
};
// The sarraf's own call: its owner calls the wallet's execute (no bundler).
const tx = ({ address, functionName, args = [], value = 0n }) =>
  direct({ address: sarraf.address, functionName: "execute", args: [address, value, encodeFunctionData({ abi: A, functionName, args })] });
const read = (address, functionName, args = []) => pub.readContract({ address, abi: A, functionName, args });
const STATE = ["Waiting", "Sent", "Confirmed", "Disputed", "Undecided", "Closed"];
const stateOf = async (id, part) => STATE[(await read(dep.tomanEscrow, "partOf", [id, BigInt(part)])).state];

console.log("== toman escrow: sponsored steps through the public bundler path");
// --- a certified sarraf with real Tether (fork-only setup, direct txs) ---
await anvil("anvil_setBalance", [sOwner.address, toHex(10n ** 21n)]);
await direct({ address: CB_FACTORY, functionName: "createAccount", args: [[encodeAbiParameters([{ type: "address" }], [sOwner.address])], 0n] });
// Recovery words: the owner key itself, recorded with its own signature.
const proof = await sOwner.sign({ hash: await read(dep.recoveryModule, "backupDigest", [sarraf.address, 1]) });
await tx({ address: dep.recoveryModule, functionName: "setBackupKey", args: [1, sOwner.address, proof] });
await anvil("anvil_impersonateAccount", [MESH]);
await anvil("anvil_setBalance", [MESH, toHex(10n ** 20n)]);
const mesh = createWalletClient({ account: MESH, chain, transport: http(RPC) });
await pub.waitForTransactionReceipt({ hash: await mesh.writeContract({ address: dep.usdt, abi: A, functionName: "transfer", args: [sarraf.address, 6_000_000_000n], ...FEES }) });
await anvil("anvil_stopImpersonatingAccount", [MESH]);
await tx({ address: dep.usdt, functionName: "approve", args: [dep.reservePool, 6_000_000_000n] });
await tx({ address: dep.reservePool, functionName: "deposit", args: [6_000_000_000n] });
await anvil("evm_increaseTime", [7 * 86400 + 1]); await anvil("evm_mine", []);
execFileSync(new URL("./approve-business.sh", import.meta.url).pathname, [sarraf.address]); // reads E2E_RPC and E2E_DEPLOYMENT
await tx({ address: dep.sarrafRegistry, functionName: "evaluate" });
if (!(await read(dep.sarrafRegistry, "isCertified", [sarraf.address]))) fail("sarraf not certified");
await direct({ address: dep.paymaster, functionName: "depositFor", args: [sarraf.address], value: 20n * 10n ** 18n });
ok(`sarraf ${sarraf.address} certified (6,000 real USDT backing, recovery words set), tank 20 CELO`);

// --- the customer: a Coinbase Smart Wallet with an ECDSA owner ---
const owner = privateKeyToAccount(keccak256(toHex(`toman-e2e-${Date.now()}`)));
const account = await toCoinbaseSmartAccount({ client: pub, owners: [owner], version: "1.1" });
await direct({ address: CB_FACTORY, functionName: "createAccount", args: [[encodeAbiParameters([{ type: "address" }], [owner.address])], 0n] });
const cust = account.address;
await tx({ address: dep.memberRegistry, functionName: "addMember", args: [cust] });
ok(`customer ${cust} (CSW, ECDSA owner) is the sarraf's member`);

// --- flow 4: the sarraf buys toman for its OWN hawala (handOutEscrow) ---
const tid = BigInt(sarraf.address);
const legs = [{ amount: 10_000_000n, who: sarraf.address, payee: "0x0000000000000000000000000000000000000000" },
  { amount: 10_000_000n, who: sarraf.address, payee: "0x0000000000000000000000000000000000000000" }];
const data = encodeAbiParameters(
  [{ type: "uint8" }, { type: "address" }, { type: "uint256" }, { type: "tuple[]", components: [{ name: "amount", type: "uint256" }, { name: "who", type: "address" }, { name: "payee", type: "address" }] }],
  [2, cust, 86400n, legs]);
await tx({ address: dep.iouToken, functionName: "safeTransferFrom", args: [sarraf.address, dep.tomanEscrow, tid, 20_000_000n, data] });
const id = await read(dep.tomanEscrow, "dealCount");
ok(`deal ${id}: 20 of the sarraf's own hawala held, two parts, the customer pays toman`);

// --- the app's sponsored send (sponsor.ts), through the guard ---
const bc = createBundlerClient({ account, client: pub, transport: http(BUNDLER) });
async function sponsored(what, call) {
  const b = await pub.getBlock();
  const base = b.baseFeePerGas > 200_000_000_000n ? b.baseFeePerGas : 200_000_000_000n; // the pinned next base fee
  const f = { maxFeePerGas: base * 2n + 1_000_000n, maxPriorityFeePerGas: 1_000_000n };
  const calls = [{ to: dep.tomanEscrow, data: encodeFunctionData({ abi: A, ...call }) }];
  const draft = await bc.prepareUserOperation({ account, calls, paymasterAndData: "0x", ...f, parameters: ["factory", "fees", "nonce", "signature"] });
  const est = await bc.estimateUserOperationGas({ ...draft, account, paymasterAndData: "0x", stateOverride: [{ address: cust, balance: 10n ** 18n }] });
  const op = { ...draft, ...est, ...sponsoredGasFields({ ...est }, f, dep.paymaster, caps, await operationEnd(pub)) };
  op.signature = await account.signUserOperation(op);
  let hash;
  try { hash = await bc.request({ method: "eth_sendUserOperation", params: [formatUserOperationRequest(op), EP] }); }
  catch (e) { fail(`${what}: the bundler refused it: ${(e.details ?? e.shortMessage ?? e.message).slice(0, 300)}`); }
  let rc;
  for (let i = 0; i < 120 && !rc; i++) { rc = await bc.request({ method: "eth_getUserOperationReceipt", params: [hash] }).catch(() => null); if (!rc) await sleep(500); }
  if (!rc) fail(`${what}: not included in 60 s`);
  if (!rc.success) fail(`${what}: included but the call reverted`);
  const r = await pub.getTransactionReceipt({ hash: rc.receipt.transactionHash });
  let payer;
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== dep.paymaster.toLowerCase()) continue;
    try { const ev = decodeEventLog({ abi: A, data: l.data, topics: l.topics }); if (ev.eventName === "Sponsored" && ev.args.account.toLowerCase() === cust.toLowerCase()) payer = ev.args.payer; } catch {}
  }
  const uoe = r.logs.map((l) => { try { return decodeEventLog({ abi: UOE, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.args.userOpHash === hash);
  if (!uoe || uoe.args.paymaster.toLowerCase() !== dep.paymaster.toLowerCase()) fail(`${what}: not paid by DovizirPaymaster`);
  if (!payer || payer.toLowerCase() !== sarraf.address.toLowerCase()) fail(`${what}: charged to ${payer}, not the deal's sarraf`);
  ok(`${what}: included in block ${r.blockNumber}, sponsored, charged to the sarraf's tank (verification gas ${op.verificationGasLimit}, call gas ${op.callGasLimit})`);
}

await sponsored("member markSent part 0 (ordinary path)", { functionName: "markSent", args: [id, 0n, keccak256(toHex(`r0-${id}-${Date.now()}`)), "0x" + "0".repeat(64)] });
if ((await stateOf(id, 0)) !== "Sent") fail("part 0 not Sent");
await tx({ address: dep.memberRegistry, functionName: "removeMember", args: [cust] });
ok("the sarraf removes the customer: its steps now go through the StepRouter");
const t0 = await read(dep.paymaster, "tankOf", [sarraf.address]);
await sponsored("removed customer markSent part 1 (StepRouter)", { functionName: "markSent", args: [id, 1n, keccak256(toHex(`r1-${id}-${Date.now()}`)), "0x" + "0".repeat(64)] });
const tries = await read(dep.stepRouter, "stepTries", [keccak256(encodeAbiParameters(
  [{ type: "uint256" }, { type: "uint256" }, { type: "bytes4" }, { type: "address" }], [id, 1n, "0x82fc32fb", cust]))]);
if (tries !== 1n) fail(`the StepRouter did not count the routed markSent (stepTries ${tries})`);
ok("the StepRouter booked that step (1 of its 2 tries)");
await tx({ address: dep.tomanEscrow, functionName: "confirm", args: [id, 0n] });
ok("the sarraf confirms part 0 (held until no part is Waiting or Sent)");
await sponsored("dispute part 1 (StepRouter)", { functionName: "dispute", args: [id, 1n, 1, "0x" + "0".repeat(64)] });
if ((await stateOf(id, 1)) !== "Disputed") fail("part 1 not Disputed");
await anvil("evm_mine", []); await anvil("evm_mine", []);
await sponsored("drawJudges part 1 (StepRouter; validation reads block.number)", { functionName: "drawJudges", args: [id, 1n] });
ok(`part 1 is ${await stateOf(id, 1)} (no sarraf has opted in to judge on this fork)`);
await sponsored("payOut (StepRouter)", { functionName: "payOut", args: [id] });
if ((await read(dep.iouToken, "balanceOf", [cust, tid])) !== 10_000_000n) fail("part 0 not paid to the customer");
ok("the confirmed part is paid out to the customer");
const t1 = await read(dep.paymaster, "tankOf", [sarraf.address]);
if (!(t1 < t0)) fail("the sarraf's tank did not pay the routed steps");
await tx({ address: dep.tomanEscrow, functionName: "confirm", args: [id, 1n] });
if ((await read(dep.iouToken, "balanceOf", [cust, tid])) !== 20_000_000n) fail("the customer does not hold both parts");
if ((await read(dep.iouToken, "balanceOf", [dep.tomanEscrow, tid])) !== 0n) fail("the escrow still holds the tranche");
ok("the sarraf gives way on part 1: the customer holds all 20, the escrow none");
console.log("TOMAN ESCROW E2E OK");
