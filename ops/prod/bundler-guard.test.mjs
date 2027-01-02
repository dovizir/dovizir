// Run: node --test ops/prod/bundler-guard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  CB_FACTORY, CB_IMPLEMENTATION, CB_PROXY_CODE, ENTRYPOINT_V06, EXECUTE_WITHOUT_CHAIN_ID, checkSendStatic, checkFuel, cswUserOpHash,
  decodeWrapper, guardBody, guardCall, initCodeOwners, laneNeeds, laneOf, scrubResponse, upstreamUrl,
} from "./bundler-guard.mjs";
import { makeBook } from "./bundler-book.mjs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { encodeAbiParameters, encodeFunctionData, encodeFunctionResult, parseAbi } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");

const PM = "0xa4E00CB342B36eC9fDc4B50b3d527c3643D4C49e";
const SENDER = "0x23d5e665fc27825e71c011dc584d007c8d13a754";
const CHAIN = 42220n;
// anvil's public dev key #6
const EOA = privateKeyToAccount("0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e");
const WRAP = [{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }];
const wrap = (ownerIndex, signatureData) => encodeAbiParameters(WRAP, [{ ownerIndex: BigInt(ownerIndex), signatureData }]);
const addrOwner = (a) => encodeAbiParameters([{ type: "address" }], [a]);
const PASSKEY = "0x" + "ab".repeat(32) + "cd".repeat(32);
const CSW = parseAbi(["function ownerAtIndex(uint256) view returns (bytes)"]);
const FACTORY = parseAbi(["function createAccount(bytes[] owners, uint256 nonce) payable returns (address)"]);

/** An op's end time as the paymaster reads it: 6 bytes, `seconds` from now. */
const end = (seconds) => Math.floor(Date.now() / 1000 + seconds).toString(16).padStart(12, "0");
const base = (o = {}) => ({
  sender: SENDER, nonce: "0x0", initCode: "0x", callData: "0xb61d27f6", callGasLimit: "0x1", verificationGasLimit: "0x1",
  preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", paymasterAndData: PM + end(300), signature: wrap(0, "0x" + "11".repeat(200)), ...o,
});
/** An op signed by EOA (owner index 0), with the guard's own hash. */
const signed = async (o = {}) => {
  const op = base(o);
  op.signature = wrap(0, await EOA.sign({ hash: cswUserOpHash(op, CHAIN) }));
  return op;
};
const send = (op, ep = ENTRYPOINT_V06) => ({ jsonrpc: "2.0", id: 7, method: "eth_sendUserOperation", params: [op, ep] });
const implSlot = "0x000000000000000000000000" + CB_IMPLEMENTATION.slice(2);
/** A fake chain: the deployed sender's code, impl slot and owner at the asked index, and a base fee of 1 wei. */
const chain = (code, slot = implSlot, owner = PASSKEY) => async (_url, method) =>
  method === "eth_getCode" ? code : method === "eth_getStorageAt" ? slot : method === "eth_getBlockByNumber" ? { baseFeePerGas: "0x1" }
    : encodeFunctionResult({ abi: CSW, functionName: "ownerAtIndex", result: owner });
const ctx = (read = chain(CB_PROXY_CODE)) => ({ paymaster: PM, rpcUrl: "http://x", chainId: CHAIN, read });
const initFor = (owners) => CB_FACTORY + encodeFunctionData({ abi: FACTORY, functionName: "createAccount", args: [owners, 0n] }).slice(2);
const msg = async (call, c) => (await guardCall(call, c))?.error?.message ?? null;

test("methods: app + health pass, debug and send-now are refused", async () => {
  for (const m of ["eth_chainId", "eth_supportedEntryPoints", "eth_estimateUserOperationGas", "eth_getUserOperationReceipt", "pimlico_getUserOperationGasPrice"])
    assert.equal(await guardCall({ id: 1, method: m, params: [] }, ctx()), null, m);
  for (const m of ["debug_bundler_dumpReputation", "debug_bundler_clearState", "pimlico_sendUserOperationNow", "boost_sendUserOperation", "eth_call", "ETH_SENDUSEROPERATION", " eth_sendUserOperation", undefined])
    assert.match((await guardCall({ id: 1, method: m, params: [] }, ctx())).error.message, /not available/, String(m));
});

test("sponsored by DovizirPaymaster, deployed CB account, passkey owner: forwarded", async () => {
  assert.equal(await guardCall(send(base()), ctx()), null);
  assert.equal(await guardCall(send(base({ paymasterAndData: PM.toLowerCase() + end(300) })), ctx()), null);
});

test("self-paid CB account (the app's fallback) is allowed", async () => {
  assert.equal(await guardCall(send(base({ paymasterAndData: "0x" })), ctx()), null);
});

test("a USDT top-up passes only in its exact shape, signed by the op's own owner", () => {
  const fuelData = (sig) => encodeAbiParameters(
    [{ type: "tuple", components: [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes" }] }],
    [[5_000_000n, 1n, BigInt(Math.floor(Date.now() / 1000) + 3600), "0x" + "22".repeat(32), sig]],
  ).slice(2);
  const none = "0x34fcd5be" + "20".padStart(64, "0") + "0".repeat(64);
  const inner = wrap(0, "0x" + "11".repeat(65));
  const op = (o = {}) => base({ callData: none, paymasterAndData: PM + fuelData(inner), ...o });
  assert.equal(checkFuel(op(), PM), true);
  assert.equal(checkFuel(op({ callData: "0x" }), PM), false); // calls
  assert.equal(checkFuel(op({ paymasterAndData: PM + fuelData(wrap(1, "0x11")) }), PM), false); // another owner
  assert.equal(checkFuel(op({ paymasterAndData: PM + fuelData("0x1234") }), PM), false); // not a wrapper
  assert.equal(checkFuel(op({ paymasterAndData: PM + fuelData(inner) + "00".repeat(32) }), PM), false); // trailing bytes
  assert.equal(checkFuel(op({ paymasterAndData: "0x" + "11".repeat(20) + fuelData(inner) }), PM), false);
});

/** A top-up whose token authorization is good for `seconds` more. */
const topUp = (seconds, sig = wrap(0, "0x" + "11".repeat(65))) => ({
  callData: "0x34fcd5be" + "20".padStart(64, "0") + "0".repeat(64),
  paymasterAndData: PM + encodeAbiParameters(
    [{ type: "tuple", components: [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes" }] }],
    [[5_000_000n, 1n, BigInt(Math.floor(Date.now() / 1000) + seconds), "0x" + "22".repeat(32), sig]],
  ).slice(2),
});

// The token reads the clock inside validation: an authorization that expires
// between Alto's simulation and the bundle reverts the whole handleOps.
test("a top-up whose authorization is about to expire is refused", async () => {
  assert.equal(await guardCall(send(base(topUp(3600))), ctx()), null);
  for (const s of [-5, 2, 30]) assert.match(await msg(send(base(topUp(s))), ctx()), /paymaster not allowed/, String(s));
});

// The token signature is checked by the account too. For an address owner a
// signature that does not recover falls through to ERC-1271 on the owner (an
// EOA with EIP-7702 code): arbitrary code in validation.
test("a top-up passes only from a passkey owner", async () => {
  const c = ctx(chain(CB_PROXY_CODE, implSlot, addrOwner(EOA.address)));
  const op = await signed(topUp(3600)); // the op's own signature recovers; the token's is junk
  assert.match(await msg(send(op), c), /passkey/);
  const first = await signed({ ...topUp(3600), initCode: initFor([addrOwner(EOA.address)]) });
  assert.match(await msg(send(first), ctx()), /passkey/);
});

// An op that ends between Alto's simulation and the bundle reverts the whole handleOps (AA32).
test("a sponsored op names its end time, and it is not too near", async () => {
  for (const s of [-5, 0, 60, 115]) assert.match(await msg(send(base({ paymasterAndData: PM + end(s) })), ctx()), /ends too soon/, String(s));
  assert.equal(await guardCall(send(base({ paymasterAndData: PM + end(130) })), ctx()), null);
  for (const bad of ["", "00", end(300) + "00"]) assert.match(await msg(send(base({ paymasterAndData: PM + bad })), ctx()), /paymaster not allowed/, bad);
  // An end time is not a top-up: an address owner may sign it.
  const c = ctx(chain(CB_PROXY_CODE, implSlot, addrOwner(EOA.address)));
  assert.equal(await guardCall(send(await signed()), c), null);
});

test("another paymaster, or paymaster data appended, is refused", async () => {
  assert.match(await msg(send(base({ paymasterAndData: "0x" + "11".repeat(20) })), ctx()), /paymaster not allowed/);
  assert.match(await msg(send(base({ paymasterAndData: PM + "00" })), ctx()), /paymaster not allowed/);
});

test("first op: only a canonical createAccount through the CB factory (refused without a chain read)", async () => {
  const boom = async () => { throw new Error("must not read"); };
  assert.equal(await guardCall(send(base({ initCode: initFor([PASSKEY]) })), ctx()), null);
  assert.match(await msg(send(base({ initCode: "0x" + "22".repeat(20) + "abcd" })), ctx(boom)), /factory not allowed/);
  assert.match(await msg(send(base({ initCode: CB_FACTORY + "abcd" })), ctx(boom)), /factory call not allowed/);
  assert.match(await msg(send(base({ initCode: initFor([PASSKEY]) + "00" })), ctx(boom)), /factory call not allowed/);
  assert.match(await msg(send(base({ initCode: initFor([PASSKEY]), signature: wrap(1, "0x") })), ctx(boom)), /names no owner/);
});

test("deployed sender must be the CB proxy with the CB implementation", async () => {
  assert.match(await msg(send(base()), ctx(chain("0x6080"))), /account type/);
  assert.match(await msg(send(base()), ctx(chain(CB_PROXY_CODE, "0x" + "00".repeat(12) + "33".repeat(20)))), /implementation/);
  assert.match(await msg(send(base()), ctx(async () => { throw new Error("down"); })), /chain read failed/);
});

// The rc2 hole: a CSW whose owner is a CONTRACT is validated through ERC-1271,
// i.e. arbitrary code (reproduced: timestamp parity reverted 6/6 bundles).
test("ERC-1271 / contract owners are refused, counterfactual and deployed", async () => {
  const boom = async () => { throw new Error("must not read"); };
  const contractOwner = "0x" + "fc".repeat(20);
  // counterfactual: owner = contract, empty signatureData (the repro's op)
  assert.match(await msg(send(base({ paymasterAndData: "0x", initCode: initFor([addrOwner(contractOwner)]), signature: wrap(0, "0x") })), ctx(boom)),
    /passkey or a plain ECDSA/);
  // a 65-byte signature that does not recover to the owner falls through to ERC-1271 on-chain
  const op = await signed({ initCode: initFor([addrOwner(contractOwner)]), paymasterAndData: "0x" });
  assert.match(await msg(send(op), ctx(boom)), /does not recover/);
  // deployed: owner read through ownerAtIndex
  assert.match(await msg(send(base({ signature: wrap(0, "0x") })), ctx(chain(CB_PROXY_CODE, implSlot, addrOwner(contractOwner)))), /passkey or a plain ECDSA/);
  // removed owner slot (empty bytes) / malformed owner bytes
  assert.match(await msg(send(base()), ctx(chain(CB_PROXY_CODE, implSlot, "0x"))), /owner not allowed/);
  assert.match(await msg(send(base()), ctx(chain(CB_PROXY_CODE, implSlot, "0x" + "ff".repeat(32)))), /owner not allowed/);
});

test("an EOA owner with a recovering ECDSA signature passes; v 0/1, tampering and other chains do not", async () => {
  const c = ctx(chain(CB_PROXY_CODE, implSlot, addrOwner(EOA.address)));
  const op = await signed();
  assert.equal(await guardCall(send(op), c), null);
  assert.equal(await guardCall(send(await signed({ initCode: initFor([addrOwner(EOA.address)]) })), ctx()), null);
  // v 0/1: Solady's ecrecover branch rejects it and falls through to ERC-1271
  const w = decodeWrapper(op.signature);
  const v01 = w.signatureData.slice(0, -2) + (w.signatureData.endsWith("1b") ? "00" : "01");
  assert.match(await msg(send({ ...op, signature: wrap(0, v01) }), c), /plain ECDSA/);
  assert.match(await msg(send({ ...op, callGasLimit: "0x2" }), c), /does not recover/);
  assert.match(await msg(send(op), { ...c, chainId: 1n }), /does not recover/);
  // executeWithoutChainIdValidation is signed without the chain id
  const xc = await signed({ callData: EXECUTE_WITHOUT_CHAIN_ID + "00".repeat(64) });
  assert.equal(await guardCall(send(xc), { ...c, chainId: 1n }), null);
});

// The EntryPoint refunds the executor at the op's own gas price: an op that
// offers 0 is charged to nobody, and our executor pays for it.
test("an op that offers less than the base fee is refused, sponsored or self-paid, deployed or first", async () => {
  const baseFee = 200_000_000_000n;
  const fee = (x) => ({ maxFeePerGas: "0x" + x.toString(16), maxPriorityFeePerGas: "0x0" });
  const at = chain(CB_PROXY_CODE);
  const c = ctx(async (url, method) => (method === "eth_getBlockByNumber" ? { baseFeePerGas: "0x" + baseFee.toString(16) } : at(url, method)));
  for (const o of [{}, { paymasterAndData: "0x" }, topUp(3600), { initCode: initFor([PASSKEY]) }]) {
    for (const low of [0n, baseFee - 1n]) assert.match(await msg(send(base({ ...o, ...fee(low) })), c), /maxFeePerGas below/);
    assert.equal(await guardCall(send(base({ ...o, ...fee(baseFee) })), c), null);
  }
  for (const bad of [undefined, null, "", "x", {}]) assert.match(await msg(send(base({ maxFeePerGas: bad })), c), /maxFeePerGas/, String(bad));
  // no base fee, no answer: never let an op through unpriced
  const down = ctx(async (url, method) => { if (method === "eth_getBlockByNumber") throw new Error("down"); return at(url, method); });
  for (const o of [{}, { initCode: initFor([PASSKEY]) }]) assert.match(await msg(send(base(o)), down), /chain read failed/);
});

test("the signature must be a canonical SignatureWrapper", async () => {
  assert.match(await msg(send(base({ signature: "0x1234" })), ctx()), /not a Coinbase Smart Wallet signature/);
  assert.match(await msg(send(base({ signature: base().signature + "00" })), ctx()), /not a Coinbase Smart Wallet signature/);
  assert.match(await msg(send(base({ signature: 5 })), ctx()), /not a Coinbase Smart Wallet signature/);
});

test("EIP-7702 ops, extra params and other entry points are refused", async () => {
  assert.match(await msg(send(base({ eip7702Auth: { address: SENDER, chainId: "0x1", nonce: "0x0", r: "0x1", s: "0x1", yParity: "0x0" } })), ctx()), /7702/);
  assert.equal(await guardCall(send(base({ eip7702Auth: null })), ctx()), null);
  assert.match(await msg({ id: 1, method: "eth_sendUserOperation", params: [base(), ENTRYPOINT_V06, {}] }, ctx()), /bad params/);
  assert.match(checkSendStatic([base(), "0x0000000071727De22E5E9d8BAf0edAc6f37da032"], PM).refusal, /v0.6/);
});

test("initCodeOwners decodes only canonical createAccount calls", () => {
  assert.deepEqual(initCodeOwners(initFor([PASSKEY])), [PASSKEY]);
  assert.equal(initCodeOwners(CB_FACTORY + "deadbeef"), null);
});

test("upstream path: Alto's rpc routes only, never another host", () => {
  const u = "http://127.0.0.1:4438";
  assert.equal(upstreamUrl(u, "/rpc"), u + "/rpc");
  assert.equal(upstreamUrl(u, "/v2/rpc?x=1"), u + "/v2/rpc");
  assert.equal(upstreamUrl(u, "/"), u + "/");
  assert.equal(upstreamUrl(u, "@evil.example/"), u + "/");
  assert.equal(upstreamUrl(u, "/metrics"), u + "/");
});

test("a batch is forwarded only if every call passes", async () => {
  assert.deepEqual(await guardBody([{ id: 1, method: "eth_chainId" }, send(base())], ctx()), { forward: true });
  const g = await guardBody([{ id: 1, method: "eth_chainId" }, { id: 2, method: "debug_bundler_clearState" }], ctx());
  assert.equal(g.forward, false);
  assert.equal(g.response.length, 2);
  assert.match(g.response[1].error.message, /not available/);
  assert.equal((await guardBody([], ctx())).forward, false);
});

test("rc4 lanes: known = sponsored send of a known sender; other sends; everything else is a read", () => {
  let t = 1_000_000_000;
  const book = makeBook({ paymaster: PM, now: () => t });
  const c = { paymaster: PM, book };
  assert.equal(laneOf(send(base()), c), "send"); // sponsored, but the sender has no included op yet
  book.included(SENDER);
  assert.equal(laneOf(send(base()), c), "known");
  assert.equal(laneOf(send(base({ sender: SENDER.toUpperCase().replace("0X", "0x") })), c), "known");
  assert.equal(laneOf(send(base({ paymasterAndData: "0x" })), c), "send"); // self-paid: not the known lane
  assert.equal(laneOf(send(base({ paymasterAndData: PM })), c), "send");
  for (const m of ["eth_estimateUserOperationGas", "eth_getUserOperationReceipt", "eth_getUserOperationByHash", "eth_chainId",
    "eth_supportedEntryPoints", "pimlico_getUserOperationGasPrice", "pimlico_getUserOperationStatus", "debug_bundler_clearState"]) {
    assert.equal(laneOf({ method: m, params: [] }, c), "read", m);
  }
  assert.equal(laneOf({ method: "eth_sendUserOperation", params: "junk" }, c), "send");
  assert.equal(laneOf(null, c), "read");
  // a strike takes the sender out of the known lane until it has an op included again
  book.strike(SENDER + "#0", "test");
  assert.equal(laneOf(send(base()), c), "send");
  book.included(SENDER);
  assert.equal(laneOf(send(base()), c), "known");
  // known for 7 days
  t += 8 * 24 * 3600_000;
  assert.equal(laneOf(send(base()), c), "send");
  assert.deepEqual(laneNeeds([send(base()), { method: "eth_chainId" }, { method: "eth_getUserOperationReceipt" }], c), { send: 1, read: 2 });
});

test("the keyed RPC URL never reaches a caller through Alto's reply (verify/v1-rc4-limits)", async () => {
  const rpcUrl = "http://127.0.0.1:26210/v2/SECRETKEY123";
  // Alto 0.0.21's own reply to eth_getUserOperationByHash while the RPC answers 429.
  const alto = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message:
    `HTTP request failed.\n\nStatus: 429\nURL: ${rpcUrl}\nRequest body: {"method":"eth_getLogs"}\n\nDetails: "${rpcUrl}"` } });
  assert.ok(!scrubResponse(alto, rpcUrl).includes("SECRETKEY123"));
  assert.match(JSON.parse(scrubResponse(alto, "http://other/")).error.message, /URL: http:\/\/127\.0\.0\.1:26210\/…/);
  assert.equal(scrubResponse("oops " + rpcUrl, rpcUrl).includes("SECRETKEY123"), false, "non-JSON is replaced");
  const clean = '{"jsonrpc":"2.0","id":1, "result":"0xa4ec"}';
  assert.equal(scrubResponse(clean, rpcUrl), clean, "untouched");

  // And through the running guard, in front of a stub that is both the RPC and Alto.
  const stub = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const isRpc = req.url.startsWith("/v2/");
      res.writeHead(isRpc ? 200 : 500, { "content-type": "application/json" });
      res.end(isRpc ? '{"jsonrpc":"2.0","id":1,"result":"0xa4ec"}' : alto);
    });
  });
  await new Promise((r) => stub.listen(26210, "127.0.0.1", r));
  const guard = spawn(process.execPath, [fileURLToPath(new URL("./bundler-guard.mjs", import.meta.url))],
    { env: { PATH: process.env.PATH, GUARD_PORT: "26211", UPSTREAM: "http://127.0.0.1:26210", RPC_URL: rpcUrl, PAYMASTER: PM } });
  try {
    await new Promise((resolve, reject) => { guard.stdout.once("data", resolve); guard.once("exit", reject); });
    const r = await fetch("http://127.0.0.1:26211/rpc", { method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getUserOperationByHash", params: ["0x" + "11".repeat(32)] }) });
    const text = await r.text();
    assert.equal(r.status, 500);
    assert.ok(text.includes("HTTP request failed") && !text.includes("SECRETKEY123"), text);
  } finally {
    guard.kill();
    stub.close();
  }
});

test("one bad request or a client that hangs up never stops the running guard", async () => {
  const stub = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.end('{"jsonrpc":"2.0","id":1,"result":"0xa4ec"}'));
  }).listen(0, "127.0.0.1");
  const spare = net.createServer().listen(0, "127.0.0.1");
  await Promise.all([once(stub, "listening"), once(spare, "listening")]);
  const port = spare.address().port;
  await new Promise((r) => spare.close(r));
  const url = `http://127.0.0.1:${stub.address().port}`;
  const guard = spawn(process.execPath, [fileURLToPath(new URL("./bundler-guard.mjs", import.meta.url))],
    { env: { PATH: process.env.PATH, GUARD_PORT: String(port), UPSTREAM: url, RPC_URL: url, PAYMASTER: PM } });
  const post = (body) => fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", body })
    .then(async (r) => [r.status, (await r.json()).error?.code], (e) => [e.message]);
  const deep = "[".repeat(100_000) + "]".repeat(100_000);
  try {
    await new Promise((resolve, reject) => { guard.stdout.once("data", resolve); guard.once("exit", reject); });
    // A phone that loses its connection while sending.
    const phone = net.connect(port, "127.0.0.1");
    phone.write("POST /rpc HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{");
    await new Promise((r) => setTimeout(r, 200));
    phone.destroy();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(await post('{"id":1,"method":"eth_chainId"}'), [200, undefined], "served after a client hung up");
    assert.deepEqual(await post('{"id":1,"method":{"toString":null}}'), [400, -32600], "method that is not a string");
    assert.deepEqual(await post(`{"id":${deep},"method":"x"}`), [400, -32600], "deeply nested id");
    assert.deepEqual(await post('{"id":1,"method":"eth_chainId"}'), [200, undefined], "the next client is served");
  } finally {
    guard.kill();
    stub.close();
  }
});
