#!/usr/bin/env node
/**
 * rpc-guard — the public face of the qa anvil.
 *
 * Caddy sends qa.dovizir.com/_rpc → :8545 (this guard) → anvil on a private
 * port. Only what a real chain would accept from a stranger passes: reads and
 * already-signed raw transactions. Cheat methods (reset, time travel, balances)
 * and node-side signing with anvil's UNLOCKED accounts (maintainer, sarraf) are
 * refused. Operators use the private anvil port directly.
 *
 *   GUARD_PORT=8545 UPSTREAM=http://127.0.0.1:8645 node ops/qa/rpc-guard.mjs
 */
import http from "node:http";
import { fileURLToPath } from "node:url";

const ALLOWED = new Set([
  "eth_chainId", "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_gasPrice",
  "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_getBalance", "eth_getCode",
  "eth_getStorageAt", "eth_getTransactionCount", "eth_getTransactionByHash",
  "eth_getTransactionReceipt", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_getLogs", "eth_sendRawTransaction", "eth_syncing", "eth_accounts",
  "net_version", "web3_clientVersion",
]);

export function isAllowedMethod(method) {
  return typeof method === "string" && ALLOWED.has(method);
}

const refusal = (id, method) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code: -32601, message: `method not available on the public qa RPC: ${method}` },
});

/** → { forward: true } | { forward: false, response } */
export function guardBody(body) {
  if (Array.isArray(body)) {
    if (body.length === 0) return { forward: false, response: refusal(null, "(empty batch)") };
    if (body.every((c) => c && isAllowedMethod(c.method))) return { forward: true };
    return { forward: false, response: body.map((c) => refusal(c?.id, c?.method)) };
  }
  if (body && typeof body === "object") {
    return isAllowedMethod(body.method)
      ? { forward: true }
      : { forward: false, response: refusal(body.id, body.method) };
  }
  return { forward: false, response: refusal(null, "(malformed)") };
}

/**
 * Token bucket per key (client IP, and "*" for the whole proxy). Refills at
 * `perMin`/minute up to `burst`. take(key, n) → true if n tokens were spent.
 * Bounded: at most `maxKeys` buckets; when full, the stalest bucket is dropped
 * (a dropped bucket only ever restarts FULL, so no real client is locked out).
 */
export function makeLimiter({ perMin, burst, maxKeys = 50_000, now = () => Date.now() }) {
  const buckets = new Map();
  const rate = perMin / 60_000;
  return {
    take(key, n = 1) {
      const t = now();
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
        b = { tokens: burst, at: t };
      } else buckets.delete(key); // re-insert below: Map order = recency
      b.tokens = Math.min(burst, b.tokens + (t - b.at) * rate);
      b.at = t;
      buckets.set(key, b);
      if (b.tokens < n) return false;
      b.tokens -= n;
      return true;
    },
  };
}

/** Client IP: the proxy header only when the TCP peer is the local Caddy. */
export function clientIp(req) {
  const peer = req.socket?.remoteAddress ?? "";
  const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  const xff = req.headers?.["x-forwarded-for"];
  if (local && typeof xff === "string" && xff) return xff.split(",").at(-1).trim();
  return peer;
}

function serve() {
  const port = Number(process.env.GUARD_PORT ?? 8545);
  const upstream = process.env.UPSTREAM ?? "http://127.0.0.1:8645";
  const MAX = 1 << 20;
  // Rate limits (off unless set; production sets them in ops/prod/env.sh).
  // Calls in a batch count individually. Per-IP limits are generous because
  // Iranian mobile carriers put many users behind one CGNAT address; the
  // global limit is what protects the paid RPC plan.
  const perIp = Number(process.env.RPC_RATE_PER_MIN_IP ?? 0);
  const global = Number(process.env.RPC_RATE_PER_MIN_GLOBAL ?? 0);
  const maxBatch = Number(process.env.RPC_MAX_BATCH ?? 100);
  const ipLim = perIp > 0 ? makeLimiter({ perMin: perIp, burst: Math.max(50, perIp / 4) }) : null;
  const allLim = global > 0 ? makeLimiter({ perMin: global, burst: Math.max(200, global / 10), maxKeys: 1 }) : null;
  http
    .createServer((req, res) => {
      const reply = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method !== "POST") return reply(405, refusal(null, req.method));
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > MAX) req.destroy();
      });
      req.on("end", async () => {
        let body;
        try { body = JSON.parse(raw); } catch { return reply(400, refusal(null, "(bad json)")); }
        const verdict = guardBody(body);
        if (!verdict.forward) return reply(200, verdict.response);
        const calls = Array.isArray(body) ? body.length : 1;
        if (calls > maxBatch) return reply(413, refusal(null, "(batch too large)"));
        if ((ipLim && !ipLim.take(clientIp(req), calls)) || (allLim && !allLim.take("*", calls))) {
          res.setHeader("retry-after", "5");
          return reply(429, { jsonrpc: "2.0", id: Array.isArray(body) ? null : body?.id ?? null, error: { code: -32005, message: "rate limited" } });
        }
        try {
          const r = await fetch(upstream, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: raw,
          });
          res.writeHead(r.status, { "content-type": "application/json" });
          res.end(await r.text());
        } catch (e) {
          reply(502, { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32603, message: "upstream down" } });
        }
      });
    })
    .listen(port, "127.0.0.1", () => console.log(`rpc-guard :${port} → ${upstream}`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serve();
