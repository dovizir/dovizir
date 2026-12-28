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
 *   - paymaster: none (self-paid), exactly DovizirPaymaster, or DovizirPaymaster
 *     with a USDT top-up (canonical Fuel, no calls, token signature by the same
 *     account owner as the op, a PASSKEY owner, and an authorization with at
 *     least MIN_FUEL_VALIDITY_S left: the token reads the clock in validation);
 *   - sender: a Coinbase Smart Wallet, i.e. initCode through the CB factory, or
 *     deployed code equal to the CB ERC-1967 proxy with the CB implementation
 *     in its implementation slot (an account that upgraded itself is refused);
 *   - signer: the CSW owner the signature names must make validation a pure
 *     function of the op. CSW code is fixed, but its OWNERS are not: a 32-byte
 *     owner that is a contract is asked through ERC-1271, i.e. arbitrary code
 *     (TIMESTAMP, its own toggle, ...). verify/v1-rc2-bundler reproduced that on a
 *     Celo fork: a stranger's self-paid CSW whose owner contract answers by
 *     timestamp parity reverted 6 of 6 of our bundles it got into (0.056 CELO of
 *     executor gas each, 0 for the attacker). So only these pass:
 *       · a 64-byte owner (passkey: WebAuthn/P-256, pure);
 *       · a 32-byte (address) owner with a 65-byte ECDSA signature (v 27/28)
 *         that recovers to it over the op's hash, checked HERE. Solady's
 *         SignatureCheckerLib tries ecrecover before ERC-1271, so a signature
 *         that recovers is accepted on-chain whatever code the owner has;
 *     and the wrapper and the factory call must be canonical ABI (so the guard
 *     and the contracts decode the same owner index and owners);
 *   - no eip7702Auth (Alto would put an authorization in OUR bundle tx);
 *   - methods: what the app and health.mjs use; no debug_*, no
 *     pimlico_sendUserOperationNow / boost_sendUserOperation;
 *   - rate (rc4): every call here costs Alto several paid-RPC calls and
 *     /_bundler is outside rpc-guard's budget, so calls are limited, all in
 *     memory and before any upstream call, in this order:
 *       1. per client IP, a plain token bucket (BUNDLER_RATE_PER_MIN_IP), so
 *          one host cannot eat the guard's CPU;
 *       2. three LANES, each its own budget (calls/minute), fair-shared by
 *          client subnet (/24, /48: makeFairLimiter in ../qa/rpc-guard.mjs):
 *            known  BUNDLER_RATE_PER_MIN_KNOWN  eth_sendUserOperation sponsored
 *                   by DovizirPaymaster from a sender with an op included in
 *                   the last 7 days (the book's "known" senders);
 *            send   BUNDLER_RATE_PER_MIN_SEND   every other send (first-time
 *                   and self-paid senders);
 *            read   BUNDLER_RATE_PER_MIN_READ   everything else: estimates,
 *                   receipts, getUserOperationByHash, status, gas price,
 *                   supportedEntryPoints, chainId.
 *     A flood of one kind cannot spend another lane's budget, and within a
 *     lane a heavy subnet is held to its fair share once the lane is under
 *     pressure, so a light client (a member: one estimate, one send, a few
 *     receipt polls per payment) keeps passing. rc3's single global bucket
 *     (6000/min) was drained by ~5 IPs at the per-IP limit, refusing EVERY
 *     member. Threat model and sizing: README.md "Bundler and RPC rate limits".
 *     The client IP is the X-Real-IP header, trusted ONLY when the TCP peer is
 *     loopback (the SPA caddy); the root Caddy sets it from the real peer
 *     (Caddyfile.example `header_up X-Real-IP {client_ip}`), overwriting any
 *     value the client sent. (rc2: the SPA caddy rewrote X-Forwarded-For to
 *     127.0.0.1, so per-IP was impossible.)
 *   - v1.1 courier: a relay of a courier note whose validBefore is within
 *     BUNDLER_COURIER_EXPIRY_MARGIN_S (120 s) is refused. DovizirPaymaster
 *     turns the note window into the op's validUntil, and Alto (unsafe) only
 *     drops ops with validUntil < now + 5: one included after its note
 *     expired reverts the whole handleOps with AA32, at our executor's cost
 *     (verify #93, "expiry race"). Only calls to the courier relay
 *     (COURIER_RELAY, else DovizirPaymaster.courier()) are looked at; without
 *     a relay the check is off, and every other op is unaffected;
 *   - rc3, bundler-book.mjs: a per-sender PENALTY after an op of that sender
 *     failed at bundling and the failure is attributable to the sender's own
 *     validation (escalating 10 min / 1 h / 24 h, persisted in GUARD_STATE), a
 *     per-sender cap on ops in flight, and an executor CIRCUIT BREAKER (5+
 *     reverted bundles in 30 min: only sponsored ops and known senders).
 * What it cannot stop: state that a THIRD tx flips between Alto's last
 * simulation and the bundle (an owner removing the signing key, a sarraf
 * removing a member, a front-run of the same op): those still revert a bundle,
 * at the cost of one tx to the attacker each (health.mjs "reverted bundles").
 *
 *   GUARD_PORT=4437 UPSTREAM=http://127.0.0.1:4438 RPC_URL=… PAYMASTER=0x… [CHAIN_ID=42220] \
 *     node ops/prod/bundler-guard.mjs
 */
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { makeFairLimiter, makeLimiter, subnetOf } from "../qa/rpc-guard.mjs";
import {
  DEFAULTS, GET_NONCE_ABI, MIN, healthReverts, loadBook, makeBook, makeTracker, parseLadder, revertData, saveBook, simulateCalldata,
} from "./bundler-book.mjs";
import { redact } from "./health-lib.mjs";
const require = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const {
  decodeAbiParameters, decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256,
  parseAbi, recoverAddress,
} = require("viem");

export const ENTRYPOINT_V06 = "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789";
export const CB_FACTORY = "0xba5ed110efdba3d005bfc882d75358acbbb85842";
export const CB_IMPLEMENTATION = "0x00000110dcdedc9581cb5ecb8467282f2926534d"; // CB Smart Wallet v1.1
/** Runtime code of every account the CB factory deploys (LibClone ERC-1967 proxy). */
export const CB_PROXY_CODE =
  "0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3";
export const ERC1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** CSW executeWithoutChainIdValidation(bytes[]): its ops are signed over a hash without the chain id. */
export const EXECUTE_WITHOUT_CHAIN_ID = "0x2c2abd1e";
/** CSW execute / executeBatch, and CourierRelay.relay (v1.1). */
const EXEC_ABI = parseAbi([
  "function execute(address target, uint256 value, bytes data)",
  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
]);
const RELAY_ABI = parseAbi([
  "struct Authorization { address from; address to; uint256 id; uint256 amount; uint256 validAfter; uint256 validBefore; bytes32 nonce; }",
  "function relay(Authorization a, bytes signature)",
]);
const COURIER_ABI = parseAbi(["function courier() view returns (address)"]);
export const DEFAULT_COURIER_EXPIRY_MARGIN_S = 120;
const FACTORY_ABI = parseAbi(["function createAccount(bytes[] owners, uint256 nonce) payable returns (address)"]);
const CSW_ABI = parseAbi(["function ownerAtIndex(uint256 index) view returns (bytes)"]);
const WRAPPER = [{ type: "tuple", components: [{ name: "ownerIndex", type: "uint256" }, { name: "signatureData", type: "bytes" }] }];

const ALLOWED = new Set([
  "eth_chainId", "eth_supportedEntryPoints", "eth_estimateUserOperationGas", "eth_sendUserOperation",
  "eth_getUserOperationByHash", "eth_getUserOperationReceipt",
  "pimlico_getUserOperationGasPrice", "pimlico_getUserOperationStatus",
]);

const err = (id, message, code = -32601) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const lower = (x) => (typeof x === "string" ? x.toLowerCase() : "");
const isHex = (x) => typeof x === "string" && /^0x([0-9a-fA-F]{2})*$/.test(x);

const FUEL = [{ type: "tuple", components: [
  { name: "usdtAmount", type: "uint256" }, { name: "minCeloOut", type: "uint256" },
  { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "signature", type: "bytes" },
] }];
/** executeBatch([]): the only call data a top-up may carry. */
const NO_CALLS = "0x34fcd5be" + "20".padStart(64, "0") + "0".repeat(64);

/** How long a top-up's token authorization must still be good for when it is
 *  submitted (the app signs one hour). Less, and it can expire between Alto's
 *  simulation and the bundle, reverting the whole handleOps at our cost. */
export const MIN_FUEL_VALIDITY_S = 120;

/** A USDT top-up: the paymaster's address then exactly abi.encode(Fuel). The
 *  token's signature check runs the account's code during validation, so it
 *  must name the SAME owner as the op, whose kind {checkSigner} restricts. */
export function checkFuel(op, paymaster, now = Date.now()) {
  const pmd = lower(op.paymasterAndData);
  if (pmd.length > 4096 || pmd.slice(0, 42) !== lower(paymaster)) return false;
  const data = "0x" + pmd.slice(42);
  if (!isHex(data) || lower(op.callData) !== NO_CALLS) return false;
  try {
    const [fuel] = decodeAbiParameters(FUEL, data);
    if (lower(encodeAbiParameters(FUEL, [fuel])) !== data) return false;
    if (fuel.validBefore < BigInt(Math.floor(now / 1000) + MIN_FUEL_VALIDITY_S)) return false;
    const inner = decodeWrapper(fuel.signature);
    const outer = decodeWrapper(op.signature);
    return !!inner && !!outer && inner.ownerIndex === outer.ownerIndex;
  } catch {
    return false;
  }
}

/**
 * The static part of the policy (no chain reads). → null if acceptable so far,
 * else the refusal message. `needsCode` tells whether the sender's deployed
 * code must still be checked.
 */
export function checkSendStatic(params, paymaster) {
  if (!Array.isArray(params) || params.length !== 2) return { refusal: "bad params" };
  const [op, ep] = params;
  if (lower(ep) !== ENTRYPOINT_V06) return { refusal: "only EntryPoint v0.6" };
  if (!op || typeof op !== "object" || Array.isArray(op)) return { refusal: "bad user operation" };
  if (op.eip7702Auth !== undefined && op.eip7702Auth !== null) return { refusal: "EIP-7702 user operations are not allowed on this bundler" };
  const pmd = lower(op.paymasterAndData ?? "0x");
  if (pmd !== "0x" && pmd !== lower(paymaster) && !checkFuel(op, paymaster)) return { refusal: "paymaster not allowed on this bundler" };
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

/** op.signature → { ownerIndex, signatureData }, or null unless it is the canonical CSW SignatureWrapper. */
export function decodeWrapper(signature) {
  if (!isHex(signature)) return null;
  try {
    const [w] = decodeAbiParameters(WRAPPER, signature);
    return lower(encodeAbiParameters(WRAPPER, [w])) === lower(signature) ? w : null;
  } catch {
    return null;
  }
}

/** CB factory initCode → its owners (bytes[]), or null unless it is a canonical createAccount call. */
export function initCodeOwners(initCode) {
  const data = "0x" + lower(initCode).slice(42);
  if (!isHex(data)) return null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: FACTORY_ABI, data });
    if (functionName !== "createAccount") return null;
    return lower(encodeFunctionData({ abi: FACTORY_ABI, functionName, args })) === data ? args[0] : null;
  } catch {
    return null;
  }
}

/**
 * The hash CSW v1.1 validateUserOp checks the signature against: the standard
 * v0.6 userOpHash, or (executeWithoutChainIdValidation) the same without the
 * chain id. Numbers are parsed as Alto parses them (hex string or JSON number).
 */
export function cswUserOpHash(op, chainId) {
  const n = (x) => BigInt(x);
  for (const k of ["initCode", "callData", "paymasterAndData"]) if (!isHex(op[k] ?? "")) throw new Error(`bad ${k}`);
  if (!/^0x[0-9a-f]{40}$/.test(lower(op.sender))) throw new Error("bad sender");
  const packed = encodeAbiParameters(
    ["address", "uint256", "bytes32", "bytes32", "uint256", "uint256", "uint256", "uint256", "uint256", "bytes32"].map((type) => ({ type })),
    [lower(op.sender), n(op.nonce), keccak256(op.initCode), keccak256(op.callData), n(op.callGasLimit), n(op.verificationGasLimit),
      n(op.preVerificationGas), n(op.maxFeePerGas), n(op.maxPriorityFeePerGas), keccak256(op.paymasterAndData)],
  );
  const inner = keccak256(packed);
  if (lower(op.callData).slice(0, 10) === EXECUTE_WITHOUT_CHAIN_ID) {
    return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }], [inner, ENTRYPOINT_V06]));
  }
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "uint256" }], [inner, ENTRYPOINT_V06, BigInt(chainId)]));
}

/**
 * The signing owner's bytes (from initCode, or ownerAtIndex on the deployed
 * account) + the op → null if its validation is a pure function of the op,
 * else the refusal message.
 */
export async function checkSigner(op, wrapper, ownerBytes, chainId) {
  const ob = lower(ownerBytes);
  if (ob.length === 2 + 128) return null; // passkey (x, y): WebAuthn over P-256, no external call
  // A top-up has a SECOND signature (the token's), which is not checked here:
  // for an address owner one that does not recover runs the owner's code.
  if (lower(op.paymasterAndData ?? "0x").length > 42) return "a top-up must be signed by a passkey on this bundler";
  if (ob.length !== 2 + 64) return "account owner not allowed on this bundler";
  if (!/^0x0{24}[0-9a-f]{40}$/.test(ob)) return "account owner not allowed on this bundler";
  const owner = "0x" + ob.slice(-40);
  const sig = lower(wrapper.signatureData);
  // Exactly the form Solady's ecrecover branch takes (65 bytes, v 27/28);
  // anything else falls through to ERC-1271 on the owner, i.e. arbitrary code.
  if (sig.length !== 2 + 130 || !["1b", "1c"].includes(sig.slice(-2))) return "signature must be a passkey or a plain ECDSA signature on this bundler";
  try {
    const signer = await recoverAddress({ hash: cswUserOpHash(op, chainId), signature: sig });
    if (lower(signer) === owner) return null;
  } catch {
    /* refused below */
  }
  return "signature does not recover to the account owner (ERC-1271 owners are not allowed on this bundler)";
}

/**
 * The validBefore of every courier relay() an op's callData makes (CSW
 * execute / executeBatch to `relay`). [] for any other op, including one the
 * ABI cannot decode: this check only ever refuses what it can read.
 */
export function courierDeadlines(callData, relay) {
  const r = lower(relay);
  if (!/^0x[0-9a-f]{40}$/.test(r) || r === "0x" + "0".repeat(40) || !isHex(callData)) return [];
  let calls;
  try {
    const { functionName, args } = decodeFunctionData({ abi: EXEC_ABI, data: callData });
    calls = functionName === "execute" ? [{ target: args[0], data: args[2] }] : args[0];
  } catch {
    return [];
  }
  const out = [];
  for (const c of calls) {
    if (lower(c.target) !== r) continue;
    try {
      const { functionName, args } = decodeFunctionData({ abi: RELAY_ABI, data: c.data });
      if (functionName === "relay") out.push(BigInt(args[0].validBefore));
    } catch {
      /* not a relay() (cancelAuthorization, garbage): no deadline */
    }
  }
  return out;
}

/** → null, or the refusal for a relay whose note expires within `marginS` of `nowS`. */
export function checkCourierExpiry(op, { relay, marginS = DEFAULT_COURIER_EXPIRY_MARGIN_S, nowS = Math.floor(Date.now() / 1000) }) {
  if (!relay || !(marginS > 0)) return null;
  const soonest = courierDeadlines(op?.callData, relay).reduce((m, v) => (m === null || v < m ? v : m), null);
  if (soonest === null) return null;
  if (soonest < BigInt(Math.floor(nowS)) + BigInt(Math.floor(marginS))) {
    return `courier note expires too soon to relay (less than ${marginS} s left): ask the payer for a new note`;
  }
  return null;
}

async function rpc(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) }).then((x) => x.json());
  if (r.error) throw new Error(r.error.message);
  return r.result;
}

/** One JSON-RPC call → null (forward it) or a refusal response. */
export async function guardCall(call, { paymaster, rpcUrl, chainId, read = rpc, book = null, ip = "", courierRelay = null, courierMarginS, now }) {
  if (!call || typeof call !== "object" || !ALLOWED.has(call.method)) {
    return err(call?.id, `method not available on this bundler: ${call?.method}`);
  }
  if (call.method !== "eth_sendUserOperation") return null;
  const s = checkSendStatic(call.params, paymaster);
  if (s.refusal) return err(call.id, s.refusal, -32602);
  const op = call.params[0];
  // v1.1 courier: calldata only, before the book (a refused relay holds no slot).
  const late = checkCourierExpiry(op, { relay: courierRelay, marginS: courierMarginS, nowS: now?.() });
  if (late) return err(call.id, late, -32602);
  // Penalty / in-flight cap / breaker: memory only, before any chain read.
  const held = book?.admit(op, ip);
  if (held) return err(call.id, held, -32005);
  const w = decodeWrapper(op.signature);
  if (!w) return err(call.id, "signature is not a Coinbase Smart Wallet signature", -32602);
  if (!s.needsCode) {
    const owners = initCodeOwners(op.initCode);
    if (!owners) return err(call.id, "account factory call not allowed on this bundler", -32602);
    if (w.ownerIndex >= BigInt(owners.length)) return err(call.id, "signature names no owner of this account", -32602);
    const why = await checkSigner(op, w, owners[Number(w.ownerIndex)], chainId);
    return why ? err(call.id, why, -32602) : null;
  }
  const sender = op.sender;
  try {
    const [code, slot, owner] = await Promise.all([
      read(rpcUrl, "eth_getCode", [sender, "latest"]),
      read(rpcUrl, "eth_getStorageAt", [sender, ERC1967_IMPL_SLOT, "latest"]),
      read(rpcUrl, "eth_call", [{ to: sender, data: encodeFunctionData({ abi: CSW_ABI, functionName: "ownerAtIndex", args: [w.ownerIndex] }) }, "latest"])
        .catch(() => null),
    ]);
    const why = checkSenderCode(code, slot);
    if (why) return err(call.id, why, -32602);
    if (owner === null) throw new Error("ownerAtIndex failed");
    const ownerBytes = decodeFunctionResult({ abi: CSW_ABI, functionName: "ownerAtIndex", data: owner });
    const bad = await checkSigner(op, w, ownerBytes, chainId);
    return bad ? err(call.id, bad, -32602) : null;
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

/**
 * The client IP for the per-IP limit: X-Real-IP, but ONLY from a loopback peer
 * (the SPA caddy, which passes on what the root Caddy set from the real peer);
 * anyone else is keyed by their own TCP address, whatever header they send.
 */
export function clientIp(req) {
  const peer = req.socket?.remoteAddress ?? "";
  const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  const h = req.headers?.["x-real-ip"];
  if (local && typeof h === "string" && /^[0-9a-fA-F.:]{2,45}$/.test(h.trim())) return h.trim().toLowerCase();
  return peer;
}

/**
 * The lane of one call (rc4; memory only, no chain read): "known" for a send
 * sponsored by DovizirPaymaster from a known sender (an op included in the
 * last 7 days and not struck since), "send" for any other send, "read" for
 * everything else. The sender is not authenticated here (Alto checks
 * signatures), so naming a member puts a stranger's op in the known lane too:
 * the lane is still fair-shared by subnet, which is what keeps it usable.
 */
export function laneOf(call, { paymaster, book = null }) {
  if (call?.method !== "eth_sendUserOperation") return "read";
  const op = Array.isArray(call.params) ? call.params[0] : null;
  if (op && typeof op === "object" && lower(op.paymasterAndData) === lower(paymaster) && book?.isGood(op.sender)) return "known";
  return "send";
}

/**
 * A body's calls → the lanes they need, { lane: count }. All of a body's
 * lanes must admit it (a batch spends its tokens in each; Alto 0.0.21 refuses
 * batches anyway, and the app never sends one).
 */
export function laneNeeds(body, ctx) {
  const need = {};
  for (const c of Array.isArray(body) ? body : [body]) { const l = laneOf(c, ctx); need[l] = (need[l] ?? 0) + 1; }
  return need;
}

/** The eth_sendUserOperation calls of a body. */
export function sendCalls(body) {
  return (Array.isArray(body) ? body : [body]).filter((c) => c?.method === "eth_sendUserOperation");
}

/** Alto's answer to a forwarded body → [{ call, hash | null }] for its send calls (matched by id, else by position). */
export function sendResults(body, response) {
  const calls = Array.isArray(body) ? body : [body];
  const res = Array.isArray(response) ? response : [response];
  const byId = new Map(res.filter((r) => r && r.id !== undefined && r.id !== null).map((r) => [JSON.stringify(r.id), r]));
  return calls.map((c, i) => ({ c, r: (c?.id !== undefined && c?.id !== null ? byId.get(JSON.stringify(c.id)) : undefined) ?? res[i] }))
    .filter(({ c }) => c?.method === "eth_sendUserOperation")
    .map(({ c, r }) => ({ call: c, hash: typeof r?.result === "string" ? r.result : null }));
}

/** The upstream URL for a request path: Alto's own routes only, never another host. */
export function upstreamUrl(upstream, path) {
  const p = typeof path === "string" ? path.split("?")[0] : "/";
  return upstream.replace(/\/$/, "") + (/^\/(v\d+\/)?rpc$/.test(p) ? p : "/");
}

/**
 * Alto's response text → what the public may see. Alto 0.0.21 puts viem's error
 * message into its reply (rpc/server.js, any non-RpcError), and that message
 * carries "URL: <RPC_URL>", i.e. the paid API key: with the RPC answering 429,
 * eth_getUserOperationByHash handed the key to any caller. Every URL in every
 * string is cut to scheme://host.
 */
export function scrubResponse(text, rpcUrl) {
  if (!text.includes("://") && !text.includes(":\\/\\/")) return text;
  try {
    return JSON.stringify(JSON.parse(text, (_k, v) => (typeof v === "string" ? redact(v, [rpcUrl]) : v)));
  } catch {
    return JSON.stringify(err(null, "bundler error", -32603));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.GUARD_PORT ?? 4437);
  const upstream = process.env.UPSTREAM ?? "http://127.0.0.1:4438";
  const ctx = { paymaster: process.env.PAYMASTER, rpcUrl: process.env.RPC_URL, chainId: process.env.CHAIN_ID };
  if (!/^0x[0-9a-fA-F]{40}$/.test(ctx.paymaster ?? "") || !ctx.rpcUrl) {
    console.error("bundler-guard: PAYMASTER and RPC_URL are required");
    process.exit(1);
  }
  try {
    const onChain = BigInt(await rpc(ctx.rpcUrl, "eth_chainId", []));
    if (ctx.chainId && BigInt(ctx.chainId) !== onChain) throw new Error(`CHAIN_ID ${ctx.chainId} but the RPC is chain ${onChain}`);
    ctx.chainId = onChain;
  } catch (e) {
    console.error(`bundler-guard: cannot read the chain id: ${e.message.replace(/https?:\/\/\S+/g, "<rpc>")}`);
    process.exit(1);
  }
  // v1.1 courier relay: COURIER_RELAY, else the paymaster's courier() (a pre-courier
  // paymaster has none: the expiry check is then off).
  const margin = Number(process.env.BUNDLER_COURIER_EXPIRY_MARGIN_S ?? DEFAULT_COURIER_EXPIRY_MARGIN_S);
  ctx.courierMarginS = Number.isFinite(margin) && margin >= 0 ? margin : DEFAULT_COURIER_EXPIRY_MARGIN_S;
  if (/^0x[0-9a-fA-F]{40}$/.test(process.env.COURIER_RELAY ?? "")) ctx.courierRelay = process.env.COURIER_RELAY;
  else {
    try {
      const r = await rpc(ctx.rpcUrl, "eth_call", [{ to: ctx.paymaster, data: encodeFunctionData({ abi: COURIER_ABI, functionName: "courier" }) }, "latest"]);
      const a = typeof r === "string" && r.length === 66 ? "0x" + r.slice(26) : null;
      ctx.courierRelay = a && !/^0x0{40}$/.test(a) ? a : null;
    } catch {
      ctx.courierRelay = null;
    }
  }
  const perIp = Number(process.env.BUNDLER_RATE_PER_MIN_IP ?? 0);
  const ipLim = perIp > 0 ? makeLimiter({ perMin: perIp, burst: Math.max(50, perIp / 4) }) : null;
  // rc4: one fair-shared budget per lane (laneOf); unset or 0 = that lane is not limited.
  const laneMin = { known: Number(process.env.BUNDLER_RATE_PER_MIN_KNOWN ?? 0), send: Number(process.env.BUNDLER_RATE_PER_MIN_SEND ?? 0),
    read: Number(process.env.BUNDLER_RATE_PER_MIN_READ ?? 0) };
  const lanes = Object.fromEntries(Object.entries(laneMin).filter(([, v]) => v > 0).map(([k, v]) => [k, makeFairLimiter({ perMin: v })]));
  if (Number(process.env.BUNDLER_RATE_PER_MIN_GLOBAL ?? 0) > 0) {
    console.error("bundler-guard: WARNING: BUNDLER_RATE_PER_MIN_GLOBAL is IGNORED since rc4 (a single bucket a few IPs could drain); " +
      "size BUNDLER_RATE_PER_MIN_KNOWN / _SEND / _READ instead (README.md \"Bundler and RPC rate limits\")");
  }
  // rc3: the book (penalties, in-flight cap, breaker), persisted in GUARD_STATE.
  const env = process.env;
  const num = (k, d) => (Number(env[k]) > 0 ? Number(env[k]) : d);
  const STATE = env.GUARD_STATE || null;
  const book = makeBook({ state: loadBook(STATE), paymaster: ctx.paymaster, cfg: {
    maxInflight: num("BUNDLER_MAX_INFLIGHT_PER_SENDER", DEFAULTS.maxInflight),
    ladderMin: parseLadder(env.BUNDLER_PENALTY_LADDER_MIN ?? DEFAULTS.ladderMin.join(",")),
    breakerReverts: num("BUNDLER_BREAKER_REVERTS", DEFAULTS.breakerReverts),
    breakerWindow: num("BUNDLER_BREAKER_WINDOW_MIN", DEFAULTS.breakerWindow / MIN) * MIN,
    attributionPerMin: num("BUNDLER_ATTRIBUTION_PER_MIN", DEFAULTS.attributionPerMin),
    log: (m) => console.log(`${new Date().toISOString()} ${m}`),
  } });
  ctx.book = book;
  const persist = () => {
    if (!book.dirty) return;
    try { saveBook(STATE, book.state); book.dirty = false; } catch (e) { console.error(`bundler-guard: state not saved: ${e.message}`); }
  };
  // Alto 0.0.21 refuses JSON-RPC batches ("Expected object, received array"): one call per op, all in parallel
  // (the tracker hands at most 20 at a time). undefined = Alto unreachable: keep waiting.
  const altoStatus = (h) => fetch(upstreamUrl(upstream, "/rpc"), { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "pimlico_getUserOperationStatus", params: [h] }), signal: AbortSignal.timeout(10_000) })
    .then((x) => x.json()).then((r) => (r && "result" in r ? (r.result ?? null) : undefined)).catch(() => undefined);
  const tracker = makeTracker(book, {
    // Alto's in-memory status (statusManager): no chain read.
    statuses: (hashes) => Promise.all(hashes.map(altoStatus)),
    // simulateValidation always reverts (ValidationResult or FailedOp): the revert data IS the verdict.
    simulate: async (op) => {
      const r = await fetch(ctx.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: ENTRYPOINT_V06, data: simulateCalldata(op) }, "latest"] }) })
        .then((x) => x.json());
      return r.error ? revertData(r.error) : null;
    },
    receipt: (h) => rpc(ctx.rpcUrl, "eth_getTransactionReceipt", [h]),
    // AA25 only: is the op's nonce used (blamed) or ahead of the account's (a gap behind a dropped op: not)?
    nonceOf: async (sender, key) => decodeFunctionResult({ abi: GET_NONCE_ABI, functionName: "getNonce",
      data: await rpc(ctx.rpcUrl, "eth_call", [{ to: ENTRYPOINT_V06, data: encodeFunctionData({ abi: GET_NONCE_ABI, functionName: "getNonce", args: [sender, key] }) }, "latest"]) }),
  });
  // health.mjs's state (the executor's own txs, read every 5 min) also feeds the breaker.
  const HEALTH = env.HEALTH_STATE || null;
  let lastHealth = 0;
  (async function loop() {
    for (;;) {
      try {
        if (HEALTH && Date.now() - lastHealth > 30_000) {
          lastHealth = Date.now();
          for (const r of healthReverts(HEALTH)) book.noteRevert(r.h, r.t);
        }
        await tracker();
      } catch (e) {
        console.error(`bundler-guard: tracker: ${String(e?.message).replace(/https?:\/\/\S+/g, "<rpc>")}`);
      }
      persist();
      await new Promise((r) => setTimeout(r, 2000));
    }
  })();
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { persist(); process.exit(0); });

  http.createServer(async (req, res) => {
    const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method !== "POST") return send(405, err(null, "POST only", -32600));
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > 256 * 1024) return send(413, err(null, "too large", -32600)); }
    let body;
    try { body = JSON.parse(raw); } catch { return send(400, err(null, "parse error", -32700)); }
    const n = Array.isArray(body) ? Math.max(1, body.length) : 1;
    const ip = clientIp(req);
    // Memory only, before ANY upstream call: a refused flood costs no paid RPC.
    let limited = !!ipLim && !ipLim.take(ip, n);
    if (!limited) {
      const net = subnetOf(ip);
      for (const [lane, k] of Object.entries(laneNeeds(body, { paymaster: ctx.paymaster, book }))) {
        if (lanes[lane] && !lanes[lane].take(net, k)) { limited = true; break; }
      }
    }
    if (limited) {
      res.setHeader("retry-after", "5");
      return send(429, err(Array.isArray(body) ? null : body?.id, "rate limited", -32005));
    }
    const g = await guardBody(body, { ...ctx, ip });
    if (!g.forward) return send(200, g.response);
    // Hold the in-flight slots (re-checked: requests interleave across the guard's awaits).
    const ops = sendCalls(body).map((c) => c.params[0]);
    const held = ops.length ? book.reserve(ops, ip) : null;
    if (held) {
      const out = (Array.isArray(body) ? body : [body]).map((c) => err(c?.id, held, -32005));
      return send(200, Array.isArray(body) ? out : out[0]);
    }
    try {
      const up = await fetch(upstreamUrl(upstream, req.url), { method: "POST", headers: { "content-type": "application/json" }, body: raw,
        signal: AbortSignal.timeout(60_000) });
      const text = await up.text();
      if (ops.length) {
        try {
          for (const { call, hash } of sendResults(body, JSON.parse(text))) if (hash) book.track(hash, call.params[0]);
        } catch { /* not JSON: nothing to track */ }
      }
      res.writeHead(up.status, { "content-type": "application/json" });
      res.end(scrubResponse(text, ctx.rpcUrl));
    } catch {
      send(502, err(null, "bundler unavailable", -32603));
    } finally {
      if (ops.length) { book.release(ops, ip); persist(); }
    }
  }).listen(port, "127.0.0.1", () => console.log(`bundler-guard :${port} → ${upstream} (paymaster ${ctx.paymaster}, chain ${ctx.chainId}, ` +
    `lanes ${Object.entries(laneMin).map(([k, v]) => `${k} ${v > 0 ? `${v}/min` : "unlimited"}`).join(" / ")} fair-shared by /24 and /48, ` +
    `${perIp > 0 ? `${perIp}/min/IP` : "no per-IP limit"}, ` +
    `max ${book.cfg.maxInflight} in flight/sender, penalties ${book.cfg.ladderMin.join("/")} min, ` +
    `breaker ${book.cfg.breakerReverts}/${book.cfg.breakerWindow / MIN} min, state ${STATE ?? "in memory only"}, ` +
    `courier expiry margin ${ctx.courierRelay && ctx.courierMarginS > 0 ? `${ctx.courierMarginS} s (relay ${ctx.courierRelay})` : "off (no courier relay)"})`));
}
