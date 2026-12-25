// Run: node --test ops/prod/bundler-guard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CB_FACTORY, CB_IMPLEMENTATION, CB_PROXY_CODE, ENTRYPOINT_V06, checkSendStatic, guardBody, guardCall,
} from "./bundler-guard.mjs";

const PM = "0xa4E00CB342B36eC9fDc4B50b3d527c3643D4C49e";
const SENDER = "0x23d5e665fc27825e71c011dc584d007c8d13a754";
const op = (o = {}) => ({ sender: SENDER, initCode: "0x", paymasterAndData: PM, ...o });
const send = (o, ep = ENTRYPOINT_V06) => ({ jsonrpc: "2.0", id: 7, method: "eth_sendUserOperation", params: [op(o), ep] });
const implSlot = "0x000000000000000000000000" + CB_IMPLEMENTATION.slice(2);
const chain = (code, slot = implSlot) => async (_url, method) => (method === "eth_getCode" ? code : slot);
const ctx = (read = chain(CB_PROXY_CODE)) => ({ paymaster: PM, rpcUrl: "http://x", read });

test("methods: app + health pass, debug and send-now are refused", async () => {
  for (const m of ["eth_chainId", "eth_supportedEntryPoints", "eth_estimateUserOperationGas", "eth_getUserOperationReceipt", "pimlico_getUserOperationGasPrice"])
    assert.equal(await guardCall({ id: 1, method: m, params: [] }, ctx()), null, m);
  for (const m of ["debug_bundler_dumpReputation", "debug_bundler_clearState", "pimlico_sendUserOperationNow", "boost_sendUserOperation", "eth_call", undefined])
    assert.match((await guardCall({ id: 1, method: m, params: [] }, ctx())).error.message, /not available/, String(m));
});

test("sponsored by DovizirPaymaster, deployed CB account: forwarded", async () => {
  assert.equal(await guardCall(send({}), ctx()), null);
  assert.equal(await guardCall(send({ paymasterAndData: PM.toLowerCase() }), ctx()), null);
});

test("self-paid CB account (the app's fallback) is allowed", async () => {
  assert.equal(await guardCall(send({ paymasterAndData: "0x" }), ctx()), null);
});

test("another paymaster, or paymaster data appended, is refused", async () => {
  assert.match((await guardCall(send({ paymasterAndData: "0x" + "11".repeat(20) }), ctx())).error.message, /paymaster not allowed/);
  assert.match((await guardCall(send({ paymasterAndData: PM + "00" }), ctx())).error.message, /paymaster not allowed/);
});

test("first op: only through the CB factory (no chain read needed)", async () => {
  const boom = async () => { throw new Error("must not read"); };
  assert.equal(await guardCall(send({ initCode: CB_FACTORY + "abcd" }), ctx(boom)), null);
  assert.match((await guardCall(send({ initCode: "0x" + "22".repeat(20) + "abcd" }), ctx(boom))).error.message, /factory not allowed/);
});

test("deployed sender must be the CB proxy with the CB implementation", async () => {
  assert.match((await guardCall(send({}), ctx(chain("0x6080")))).error.message, /account type/);
  assert.match((await guardCall(send({}), ctx(chain(CB_PROXY_CODE, "0x" + "00".repeat(12) + "33".repeat(20))))).error.message, /implementation/);
  assert.match((await guardCall(send({}), ctx(async () => { throw new Error("down"); }))).error.message, /chain read failed/);
});

test("only EntryPoint v0.6", () => {
  assert.match(checkSendStatic([op(), "0x0000000071727De22E5E9d8BAf0edAc6f37da032"], PM).refusal, /v0.6/);
});

test("a batch is forwarded only if every call passes", async () => {
  assert.deepEqual(await guardBody([{ id: 1, method: "eth_chainId" }, send({})], ctx()), { forward: true });
  const g = await guardBody([{ id: 1, method: "eth_chainId" }, { id: 2, method: "debug_bundler_clearState" }], ctx());
  assert.equal(g.forward, false);
  assert.equal(g.response.length, 2);
  assert.match(g.response[1].error.message, /not available/);
  assert.equal((await guardBody([], ctx())).forward, false);
});
