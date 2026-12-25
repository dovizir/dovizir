#!/usr/bin/env node
/**
 * bundler-guard: the public face of production Alto (/_bundler → here → Alto
 * on a private port).
 *
 * Production runs Alto in UNSAFE mode (env.sh: 0.0.21's safe mode rejects every
 * EntryPoint v0.6 op, and unsafe mode has no reputation manager, so nothing can
 * get DovizirPaymaster throttled or banned). Unsafe mode also drops ERC-7562's
 * opcode and storage rules for strangers' entities: an account or paymaster
 * whose validation depends on TIMESTAMP, NUMBER or its own toggle passes the
 * bundler's simulation, then fails on-chain, and the whole handleOps reverts
 * on OUR executor's gas, for free and forever. This guard admits only the
 * entities whose validation we know:
 *   - paymaster: none (self-paid) or exactly DovizirPaymaster;
 *   - sender: a Coinbase Smart Wallet, i.e. initCode through the CB factory, or
 *     deployed code equal to the CB ERC-1967 proxy with the CB implementation
 *     in its implementation slot (an account that upgraded itself is refused);
 *   - methods: what the app and health.mjs use; no debug_*, no
 *     pimlico_sendUserOperationNow / boost_sendUserOperation.
 *
 *   GUARD_PORT=4437 UPSTREAM=http://127.0.0.1:4438 RPC_URL=… PAYMASTER=0x… \
 *     node ops/prod/bundler-guard.mjs
 */
import http from "node:http";
import { fileURLToPath } from "node:url";

export const ENTRYPOINT_V06 = "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789";
export const CB_FACTORY = "0xba5ed110efdba3d005bfc882d75358acbbb85842";
export const CB_IMPLEMENTATION = "0x00000110dcdedc9581cb5ecb8467282f2926534d"; // CB Smart Wallet v1.1
/** Runtime code of every account the CB factory deploys (LibClone ERC-1967 proxy). */
export const CB_PROXY_CODE =
  "0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3";
export const ERC1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const ALLOWED = new Set([
  "eth_chainId", "eth_supportedEntryPoints", "eth_estimateUserOperationGas", "eth_sendUserOperation",
  "eth_getUserOperationByHash", "eth_getUserOperationReceipt",
  "pimlico_getUserOperationGasPrice", "pimlico_getUserOperationStatus",
]);

const err = (id, message, code = -32601) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const lower = (x) => (typeof x === "string" ? x.toLowerCase() : "");

/**
 * The static part of the policy (no chain reads). → null if acceptable so far,
 * else the refusal message. `needsCode` tells whether the sender's deployed
 * code must still be checked.
 */
export function checkSendStatic(params, paymaster) {
  if (!Array.isArray(params) || params.length < 2) return { refusal: "bad params" };
  const [op, ep] = params;
  if (lower(ep) !== ENTRYPOINT_V06) return { refusal: "only EntryPoint v0.6" };
  if (!op || typeof op !== "object") return { refusal: "bad user operation" };
  const pmd = lower(op.paymasterAndData ?? "0x");
  if (pmd !== "0x" && pmd !== lower(paymaster)) return { refusal: "paymaster not allowed on this bundler" };
  const init = lower(op.initCode ?? "0x");
  if (init !== "0x") {
    if (init.slice(0, 42) !== CB_FACTORY) return { refusal: "account factory not allowed on this bundler" };
    return { refusal: null, needsCode: false };
  }
  if (!/^0x[0-9a-f]{40}$/.test(lower(op.sender))) return { refusal: "bad sender" };
  return { refusal: null, needsCode: true };
}

/** Deployed-sender check: CB proxy code + CB implementation. */
export function checkSenderCode(code, implSlot) {
  if (lower(code) !== CB_PROXY_CODE) return "account type not allowed on this bundler";
  if (lower(implSlot).slice(-40) !== CB_IMPLEMENTATION.slice(2)) return "account implementation not allowed on this bundler";
  return null;
}

async function rpc(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(r.error.message);
  return r.result;
}

/** One JSON-RPC call → null (forward it) or a refusal response. */
export async function guardCall(call, { paymaster, rpcUrl, read = rpc }) {
  if (!call || typeof call !== "object" || !ALLOWED.has(call.method)) {
    return err(call?.id, `method not available on this bundler: ${call?.method}`);
  }
  if (call.method !== "eth_sendUserOperation") return null;
  const s = checkSendStatic(call.params, paymaster);
  if (s.refusal) return err(call.id, s.refusal, -32602);
  if (!s.needsCode) return null;
  const sender = call.params[0].sender;
  try {
    const [code, slot] = await Promise.all([
      read(rpcUrl, "eth_getCode", [sender, "latest"]),
      read(rpcUrl, "eth_getStorageAt", [sender, ERC1967_IMPL_SLOT, "latest"]),
    ]);
    const why = checkSenderCode(code, slot);
    return why ? err(call.id, why, -32602) : null;
  } catch {
    return err(call.id, "bundler guard: chain read failed, try again", -32603);
  }
}

/** A request body → { forward: true } | { forward: false, response }. Batches: all or nothing. */
export async function guardBody(body, ctx) {
  const calls = Array.isArray(body) ? body : [body];
  if (calls.length === 0 || calls.length > 20) return { forward: false, response: err(null, "bad batch", -32600) };
  const refusals = await Promise.all(calls.map((c) => guardCall(c, ctx)));
  if (refusals.every((r) => r === null)) return { forward: true };
  const out = calls.map((c, i) => refusals[i] ?? err(c?.id, "batch refused: another call in it was refused", -32600));
  return { forward: false, response: Array.isArray(body) ? out : out[0] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.GUARD_PORT ?? 4437);
  const upstream = process.env.UPSTREAM ?? "http://127.0.0.1:4438";
  const ctx = { paymaster: process.env.PAYMASTER, rpcUrl: process.env.RPC_URL };
  if (!/^0x[0-9a-fA-F]{40}$/.test(ctx.paymaster ?? "") || !ctx.rpcUrl) {
    console.error("bundler-guard: PAYMASTER and RPC_URL are required");
    process.exit(1);
  }
  http.createServer(async (req, res) => {
    const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method !== "POST") return send(405, err(null, "POST only", -32600));
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > 256 * 1024) return send(413, err(null, "too large", -32600)); }
    let body;
    try { body = JSON.parse(raw); } catch { return send(400, err(null, "parse error", -32700)); }
    const g = await guardBody(body, ctx);
    if (!g.forward) return send(200, g.response);
    try {
      const up = await fetch(upstream + (req.url === "/" ? "" : req.url), { method: "POST", headers: { "content-type": "application/json" }, body: raw });
      res.writeHead(up.status, { "content-type": "application/json" });
      res.end(await up.text());
    } catch {
      send(502, err(null, "bundler unavailable", -32603));
    }
  }).listen(port, "127.0.0.1", () => console.log(`bundler-guard :${port} → ${upstream} (paymaster ${ctx.paymaster})`));
}
