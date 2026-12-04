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

function serve() {
  const port = Number(process.env.GUARD_PORT ?? 8545);
  const upstream = process.env.UPSTREAM ?? "http://127.0.0.1:8645";
  const MAX = 1 << 20;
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
