// Run: node --test ops/prod/bundler-guard-courier.test.mjs
// v1.1 courier: the guard refuses relay ops whose note expires within the margin,
// and is a no-op for every other op.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  CB_IMPLEMENTATION, CB_PROXY_CODE, DEFAULT_COURIER_EXPIRY_MARGIN_S, ENTRYPOINT_V06, checkCourierExpiry, courierDeadlines, guardCall,
} from "./bundler-guard.mjs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { encodeAbiParameters, encodeFunctionData, encodeFunctionResult, parseAbi } = require("viem");

const PM = "0xa4E00CB342B36eC9fDc4B50b3d527c3643D4C49e";
const SENDER = "0x23d5e665fc27825e71c011dc584d007c8d13a754";
const RELAY = "0xB45b3c335785D1613D9587fA23eD1e1Ea44b101e";
const OTHER = "0x00000000000000000000000000000000000000aa";
const NOW = 1_800_000_000;
const ABI = parseAbi([
  "struct Authorization { address from; address to; uint256 id; uint256 amount; uint256 validAfter; uint256 validBefore; bytes32 nonce; }",
  "function relay(Authorization a, bytes signature)",
  "function cancelAuthorization(bytes32 nonce)",
  "function execute(address target, uint256 value, bytes data)",
  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
  "function transfer(address to, uint256 amount)",
]);
const CSW = parseAbi(["function ownerAtIndex(uint256) view returns (bytes)"]);
const WRAP = [{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }];
const PASSKEY = "0x" + "ab".repeat(32) + "cd".repeat(32);

const relayData = (validBefore) =>
  encodeFunctionData({
    abi: ABI,
    functionName: "relay",
    args: [{ from: OTHER, to: SENDER, id: 1n, amount: 5n, validAfter: BigInt(NOW - 3600), validBefore: BigInt(validBefore), nonce: "0x" + "11".repeat(32) }, "0x1234"],
  });
const execute = (target, data) => encodeFunctionData({ abi: ABI, functionName: "execute", args: [target, 0n, data] });
const batch = (...calls) => encodeFunctionData({ abi: ABI, functionName: "executeBatch", args: [calls.map(([target, data]) => ({ target, value: 0n, data }))] });

const op = (callData) => ({
  sender: SENDER, nonce: "0x0", initCode: "0x", callData, callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1",
  maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", paymasterAndData: PM,
  signature: encodeAbiParameters(WRAP, [{ ownerIndex: 0n, signatureData: "0x" + "11".repeat(200) }]),
});
const send = (o) => ({ jsonrpc: "2.0", id: 9, method: "eth_sendUserOperation", params: [o, ENTRYPOINT_V06] });
const implSlot = "0x000000000000000000000000" + CB_IMPLEMENTATION.slice(2);
const chain = async (_u, m) =>
  m === "eth_getCode" ? CB_PROXY_CODE : m === "eth_getStorageAt" ? implSlot : encodeFunctionResult({ abi: CSW, functionName: "ownerAtIndex", result: PASSKEY });
const ctx = (o = {}) => ({ paymaster: PM, rpcUrl: "http://x", chainId: 42220n, read: chain, courierRelay: RELAY, now: () => NOW, ...o });
const msg = async (call, c) => (await guardCall(call, c))?.error?.message ?? null;

test("default margin is 120 s", () => assert.equal(DEFAULT_COURIER_EXPIRY_MARGIN_S, 120));

test("courierDeadlines: execute and executeBatch to the relay, nothing else", () => {
  assert.deepEqual(courierDeadlines(execute(RELAY, relayData(NOW + 500)), RELAY), [BigInt(NOW + 500)]);
  assert.deepEqual(courierDeadlines(execute(RELAY.toLowerCase(), relayData(NOW + 500)), RELAY), [BigInt(NOW + 500)]);
  assert.deepEqual(
    courierDeadlines(batch([OTHER, "0x"], [RELAY, relayData(NOW + 900)], [RELAY, relayData(NOW + 300)]), RELAY),
    [BigInt(NOW + 900), BigInt(NOW + 300)],
  );
  // Same relay() calldata to another contract: not a courier relay.
  assert.deepEqual(courierDeadlines(execute(OTHER, relayData(NOW)), RELAY), []);
  // cancelAuthorization has no deadline; garbage and non-CSW calldata decode to nothing.
  assert.deepEqual(courierDeadlines(execute(RELAY, encodeFunctionData({ abi: ABI, functionName: "cancelAuthorization", args: ["0x" + "22".repeat(32)] })), RELAY), []);
  assert.deepEqual(courierDeadlines(execute(RELAY, "0xd72a1c6e"), RELAY), []);
  assert.deepEqual(courierDeadlines("0xb61d27f6", RELAY), []);
  assert.deepEqual(courierDeadlines("0x", RELAY), []);
  assert.deepEqual(courierDeadlines("nothex", RELAY), []);
  // No relay configured: always empty.
  assert.deepEqual(courierDeadlines(execute(RELAY, relayData(NOW)), null), []);
  assert.deepEqual(courierDeadlines(execute(RELAY, relayData(NOW)), "0x" + "0".repeat(40)), []);
});

test("checkCourierExpiry: refuses strictly within the margin", () => {
  const at = (vb, o = {}) => checkCourierExpiry(op(execute(RELAY, relayData(vb))), { relay: RELAY, nowS: NOW, ...o });
  assert.match(at(NOW + 119), /expires too soon/);
  assert.match(at(NOW), /expires too soon/);
  assert.match(at(NOW - 10), /expires too soon/);
  assert.equal(at(NOW + 120), null);
  assert.equal(at(NOW + 7 * 86400), null);
  // Configurable (env.sh BUNDLER_COURIER_EXPIRY_MARGIN_S), 0 = off.
  assert.match(at(NOW + 500, { marginS: 600 }), /expires too soon/);
  assert.equal(at(NOW + 1, { marginS: 0 }), null);
  // A batch is refused if ANY relay in it is late.
  assert.match(checkCourierExpiry(op(batch([RELAY, relayData(NOW + 9999)], [RELAY, relayData(NOW + 60)])), { relay: RELAY, nowS: NOW }), /expires too soon/);
});

test("guardCall: a late relay is refused before any chain read or book slot", async () => {
  let reads = 0;
  let admits = 0;
  const c = ctx({ read: async (...a) => (reads++, chain(...a)), book: { admit: () => (admits++, null) } });
  const r = await guardCall(send(op(execute(RELAY, relayData(NOW + 30)))), c);
  assert.equal(r.error.code, -32602);
  assert.match(r.error.message, /less than 120 s left/);
  assert.equal(reads, 0);
  assert.equal(admits, 0);
});

test("guardCall: a relay with time left is forwarded as before", async () => {
  assert.equal(await msg(send(op(execute(RELAY, relayData(NOW + 3600)))), ctx()), null);
  assert.equal(await msg(send(op(batch([RELAY, relayData(NOW + 3600)]))), ctx()), null);
});

test("no-op for non-relay ops, whatever the clock says", async () => {
  const transfer = encodeFunctionData({ abi: ABI, functionName: "transfer", args: [OTHER, 1n] });
  for (const cd of [execute(OTHER, transfer), batch([OTHER, transfer], [OTHER, "0x"]), execute(OTHER, relayData(NOW - 1)), "0xb61d27f6"]) {
    assert.equal(await msg(send(op(cd)), ctx()), null, cd.slice(0, 10));
    // Identical verdict with the courier check disabled.
    assert.equal(await msg(send(op(cd)), ctx({ courierRelay: null })), null);
  }
  // A cancel of a note is never refused by the margin.
  const cancel = encodeFunctionData({ abi: ABI, functionName: "cancelAuthorization", args: ["0x" + "22".repeat(32)] });
  assert.equal(await msg(send(op(execute(RELAY, cancel))), ctx()), null);
});

test("no courier relay configured (pre-courier stack): even a late relay passes the guard", async () => {
  assert.equal(await msg(send(op(execute(RELAY, relayData(NOW + 1)))), ctx({ courierRelay: null })), null);
});

test("other methods are untouched", async () => {
  assert.equal(await msg({ id: 1, method: "eth_estimateUserOperationGas", params: [op(execute(RELAY, relayData(NOW))), ENTRYPOINT_V06] }, ctx()), null);
});
