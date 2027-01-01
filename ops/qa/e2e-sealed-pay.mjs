#!/usr/bin/env node
// e2e-sealed-pay.mjs: paying a @handle without being told its address, on a
// local stack of your own (deploy-v1.sh): real accounts, Alto, the paymaster,
// the indexer and its keeper.
//   1. Sara claims @sara-e2e; Ali looks her up, pays 5 and she has it in seconds.
//      No server answer on the way contains her address.
//   2. An account that cannot hold more: the money is back with Ali, unopened.
//      His history then names whom he paid by name, and not whom he paid straight.
//   3. Nobody opens it (a seal the server does not know, as if it had died):
//      ten minutes later Ali takes the money back himself, gas sponsored.
// It warps the chain's clock: never point it at a shared chain.
// Usage: ANVIL_RPC=… INDEXER=… SARRAF_KEY=<dev key> E2E_DEPLOYMENT=…/31337.json \
//          services/indexer/node_modules/.bin/tsx ops/qa/e2e-sealed-pay.mjs <bundlerUrl>
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, createWalletClient, defineChain, encodeFunctionData, formatUnits, http, parseAbi } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const { toCoinbaseSmartAccount, createBundlerClient } = require("viem/account-abstraction");
const sdk = await import("../../packages/sdk/src/index.ts");

const { ANVIL_RPC: RPC, INDEXER, SARRAF_KEY, E2E_DEPLOYMENT } = process.env;
const BUNDLER = process.argv[2];
if (!RPC || !INDEXER || !SARRAF_KEY || !E2E_DEPLOYMENT || !BUNDLER) throw new Error("usage: see the header");
const dep = JSON.parse(readFileSync(E2E_DEPLOYMENT, "utf8"));
const chainId = await createPublicClient({ transport: http(RPC) }).getChainId();
if (chainId !== 31337) throw new Error("local dev chain only");
const chain = defineChain({ id: chainId, name: "local", nativeCurrency: { name: "E", symbol: "E", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 200 });
const sarraf = privateKeyToAccount(SARRAF_KEY);
const desk = createWalletClient({ account: sarraf, chain, transport: http(RPC) });
const id = BigInt(sarraf.address);
const USD = 1_000_000n;
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? "✓" : "✗ FAIL"} ${m}`); if (!c) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms, what) => { const t = Date.now(); for (;;) { const v = await f().catch(() => undefined); if (v) return v; if (Date.now() - t > ms) throw new Error(`timeout: ${what}`); await sleep(200); } };
const asDesk = async (to, abi, functionName, args) => pub.waitForTransactionReceipt({ hash: await desk.writeContract({ address: to, abi: parseAbi([abi]), functionName, args }) });
const balance = (a) => pub.readContract({ address: dep.iouToken, abi: sdk.iouTokenAbi, functionName: "balanceOf", args: [a, id] });
const tank = () => pub.readContract({ address: dep.paymaster, abi: parseAbi(["function tankOf(address) view returns (uint256)"]), functionName: "tankOf", args: [sarraf.address] });
const caps = await sdk.readPaymasterCaps(pub, dep.paymaster);
const fees = async () => { const b = await pub.getBlock(); return { maxFeePerGas: b.baseFeePerGas * 2n + 1_000_000n, maxPriorityFeePerGas: 1_000_000n }; };

const answers = []; // every byte the payer's side got from the server
async function api(path, who, body) {
  const r = await fetch(`${INDEXER}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (who?.record) answers.push(text + JSON.stringify([...r.headers]));
  return { status: r.status, json: JSON.parse(text) };
}
async function person(name) {
  const account = await toCoinbaseSmartAccount({ client: pub, owners: [privateKeyToAccount(generatePrivateKey()), dep.recoveryModule], version: "1.1" });
  await asDesk(dep.memberRegistry, "function addMember(address)", "addMember", [account.address]);
  const bundler = createBundlerClient({ account, client: pub, transport: http(BUNDLER), pollingInterval: 200 });
  const send = async (to, data) => {
    const hash = await sdk.sendSponsoredUserOperation({ bundler, account, paymaster: dep.paymaster, fees, caps, calls: [{ to, data }] });
    const r = await bundler.waitForUserOperationReceipt({ hash });
    if (!r.success) throw new Error(`${name}: operation reverted`);
    return r;
  };
  const p = { name, account, address: account.address, send };
  const { nonce } = (await api("/session/challenge", null, {})).json;
  const signature = await account.signTypedData(sdk.buildRampSessionTypedData({ party: p.address, purpose: "ramp-read", nonce }, chainId, dep.protocolGuard));
  p.token = (await api("/session", null, { party: p.address, nonce, signature })).json.token;
  if (!p.token) throw new Error(`${name}: no session`);
  return p;
}
async function claim(p, handle) {
  const a = { signer: p.address, account: p.address, handle, action: "claim", issuedAt: BigInt(Math.floor(Date.now() / 1000)) };
  const signature = await p.account.signTypedData(sdk.buildHandleActionTypedData(a, chainId, dep.protocolGuard));
  const r = await api("/directory/handle", p, { action: { ...a, issuedAt: String(a.issuedAt) }, signature });
  if (r.status !== 201) throw new Error(`claim ${handle}: ${r.status} ${JSON.stringify(r.json)}`);
}
const tag = Math.random().toString(36).slice(2, 7);
const ali = await person("Ali"), sara = await person("Sara"), full = await person("Full");
await claim(sara, `sara-${tag}`);
await claim(full, `full-${tag}`);
await asDesk(dep.reservePool, "function issue(address,uint256)", "issue", [ali.address, 100n * USD]);
await asDesk(dep.reservePool, "function issue(address,uint256)", "issue", [full.address, 995n * USD]);
ali.record = true;
const state = (amount, seal) => pub.readContract({ address: dep.sealedPay, abi: sdk.sealedPayAbi, functionName: "stateOf", args: [sdk.sealKeyOf({ payer: ali.address, id, amount }, seal)] });
const waitEnd = (amount, seal) => until(async () => { const s = await state(amount, seal); return s === 1n || s === 2n ? s : 0n; }, 60_000, "the payment to end");
/** The transaction in which SealedPay said `event` about `seal`. */
const logOf = async (event, seal) => (await pub.getContractEvents({ address: dep.sealedPay, abi: sdk.sealedPayAbi, eventName: event, args: { seal }, fromBlock: 0n }))[0];
const gas = (r) => `${r.receipt?.gasUsed ?? r.gasUsed} gas`;

console.log("0. as before: the payer knows the address and sends directly");
await ali.send(dep.iouToken, encodeFunctionData({ abi: sdk.iouTokenAbi, functionName: "safeTransferFrom", args: [ali.address, sara.address, id, USD, "0x"] })); // deploys the account
const other = await person("Other");
const t0 = await tank();
const direct = await ali.send(dep.iouToken, encodeFunctionData({ abi: sdk.iouTokenAbi, functionName: "safeTransferFrom", args: [ali.address, other.address, id, 5n * USD, "0x"] }));
const t1 = await tank();
console.log(`  direct payment, first to this person: ${gas(direct)}; charged to the sarraf's tank for ${direct.actualGasUsed} gas`);

async function pay(q, amount) {
  const r = (await api("/directory/resolve", ali, { q })).json;
  const s = (await api("/pay/seal", ali, { q, ref: r.ref, id: String(id), amount: String(amount) })).json;
  const began = Date.now();
  const op = await ali.send(dep.iouToken, sdk.sealedPayData(dep.sealedPay, { payer: ali.address, id, amount }, s.seal));
  const paidAt = Date.now();
  const end = await waitEnd(amount, s.seal);
  return { resolved: r, seal: s.seal, op, end, payMs: paidAt - began, openMs: Date.now() - paidAt };
}

console.log("1. a payment to a handle");
const fresh = await person("Fresh");
await claim(fresh, `fresh-${tag}`);
const a = await pay(`@fresh-${tag}`, 5n * USD);
ok(a.resolved.account === undefined, "the lookup names no account");
ok(a.resolved.code === (await api("/directory/me", fresh)).json.code, "both phones show the same check code");
ok(a.end === 1n && (await balance(fresh.address)) === 5n * USD, "the recipient has 5 USDT");
const t2 = await tank();
const opened = await logOf("Delivered", a.seal);
const openRc = await pub.getTransactionReceipt({ hash: opened.transactionHash });
console.log(`  paying ${gas(a.op)}, opening ${gas(openRc)} (the payer's first of the day; deploys the opener if new)`);
console.log(`  paid after ${a.payMs} ms, arrived ${a.openMs} ms later`);
console.log(`  the sarraf's tank: direct ${formatUnits(t0 - t1, 9)} gwei, sealed ${formatUnits(t1 - t2, 9)} gwei`);
const two = await person("Two");
await claim(two, `two-${tag}`);
const t3 = await tank();
const b = await pay(`@two-${tag}`, 5n * USD);
const t4 = await tank();
const rc2 = await pub.getTransactionReceipt({ hash: (await logOf("Delivered", b.seal)).transactionHash });
console.log(`  again: paying ${gas(b.op)}, opening ${gas(rc2)}; arrived ${b.openMs} ms after paying; tank ${formatUnits(t3 - t4, 9)} gwei`);

console.log("2. the recipient cannot hold more");
const before = await balance(ali.address);
const c = await pay(`@full-${tag}`, 10n * USD);
ok(c.end === 2n && (await balance(ali.address)) === before, `the money is back with the payer (${c.openMs} ms)`);
const back = await logOf("Returned", c.seal);
const raw = await pub.getTransaction({ hash: back.transactionHash });
ok(!raw.input.toLowerCase().includes(full.address.slice(2).toLowerCase()), "and the chain does not say who it was for");

const history = await until(async () => {
  const { transfers } = (await api(`/member/${ali.address}/activity`, ali)).json;
  return transfers.filter((t) => t.party.handle).length >= 2 ? transfers : null;
}, 60_000, "the history");
const named = history.map((t) => t.party.handle).filter(Boolean).sort();
ok(named.join() === [`fresh-${tag}`, `two-${tag}`].sort().join(), "the history names whom he paid by name");
ok(history.filter((t) => t.party.kind === "member" && !t.party.handle).length === 2, "and for the two he paid straight, a member");

for (const who of [fresh, two, full, sara, other]) ok(!answers.join("").toLowerCase().includes(who.address.slice(2).toLowerCase()), `no answer to the payer contained ${who.name}'s address`);

console.log("3. nobody opens it");
const lost = `0x${"d1".repeat(32)}`;
await ali.send(dep.iouToken, sdk.sealedPayData(dep.sealedPay, { payer: ali.address, id, amount: 3n * USD }, lost));
ok((await balance(ali.address)) === before - 3n * USD, "the money waits in the contract");
const early = await ali.send(dep.sealedPay, sdk.refundSealData({ payer: ali.address, id, amount: 3n * USD }, lost)).then(() => false, () => true);
ok(early, "it cannot be taken back early");
await pub.request({ method: "evm_increaseTime", params: [600] });
await pub.request({ method: "evm_mine", params: [] });
await ali.send(dep.sealedPay, sdk.refundSealData({ payer: ali.address, id, amount: 3n * USD }, lost));
ok((await balance(ali.address)) === before, "after ten minutes the payer takes it back, gas sponsored");
ok((await balance(dep.sealedPay)) === 0n, "nothing is left in the contract");

console.log(failed ? `E2E FAILED (${failed})` : "E2E OK");
process.exit(failed ? 1 : 0);
