/**
 * A cash-out is paid by a transfer made for it. Boots the REAL server against
 * a stub RPC that knows two mined transfers of the order amount, one from last
 * week and one from now: only the new one may be reported for the order.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { encodeAbiParameters, encodeEventTopics, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildRampActionTypedData } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { getOrder, insertOrder } from "../src/ramp-store.js";

const ROOT = resolve(__dirname, "..");
const CHAIN_ID = 31337;
const GUARD = "0x3333333333333333333333333333333333333333" as const;
const IOU = "0x1111111111111111111111111111111111111111" as const;
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const customer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const abi = parseAbi([
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
]);

const AMOUNT = 1_000_000n;
const NOW = Math.floor(Date.now() / 1000);
const OLD = "0x" + "aa".repeat(32);
const NEW = "0x" + "bb".repeat(32);
/** Block 1 is a week old; every later block is from now. */
const blockOf: Record<string, string> = { [OLD]: "0x1", [NEW]: "0x2" };
const hash32 = "0x" + "11".repeat(32);
const bloom = "0x" + "00".repeat(256);

function answer(method: string, params: string[]) {
  if (method === "eth_chainId") return "0x7a69";
  if (method === "eth_blockNumber") return "0x10";
  if (method === "eth_getLogs") return [];
  if (method === "eth_getCode") return "0x";
  if (method === "eth_call") return "0x" + "1".padStart(64, "0");
  if (method === "eth_getBlockByNumber") {
    const time = params[0] === "0x1" ? NOW - 7 * 86_400 : NOW;
    return { number: params[0] === "latest" ? "0x10" : params[0], timestamp: `0x${time.toString(16)}`, hash: hash32, transactions: [] };
  }
  if (method === "eth_getTransactionReceipt" && blockOf[params[0]]) {
    const at = { blockNumber: blockOf[params[0]], blockHash: hash32, transactionHash: params[0], transactionIndex: "0x0" };
    return {
      ...at, status: "0x1", type: "0x2", from: customer.address, to: IOU, contractAddress: null,
      gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", logsBloom: bloom,
      logs: [{
        ...at, address: IOU, logIndex: "0x0", removed: false,
        topics: encodeEventTopics({ abi, eventName: "TransferSingle", args: { operator: customer.address, from: customer.address, to: sarraf.address } }),
        data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [7n, AMOUNT]),
      }],
    };
  }
  return null;
}

const dir = mkdtempSync(join(tmpdir(), "iou-sent-age-"));
const dbPath = join(dir, "main.db");
let stub: Server;
let child: ChildProcess;
let base = "";
let out = "";

const listen = (s: Server) =>
  new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as { port: number }).port)));

beforeAll(async () => {
  stub = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const m = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answer(m.method, m.params ?? []) }));
    });
  });
  const rpcPort = await listen(stub);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  child = spawn(resolve(ROOT, "node_modules/.bin/tsx"), ["src/server.ts"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH!, HOME: process.env.HOME!, RPC_URL: `http://127.0.0.1:${rpcPort}`, PORT: String(port),
      DB_PATH: dbPath, CHAIN_ID: String(CHAIN_ID), DEPLOYMENTS_DIR: dir, SARRAF_PROFILES_PATH: join(dir, "profiles.json"),
      PUSH_SECRETS_FILE: join(dir, "push.env"), PROTOCOL_GUARD_ADDRESS: GUARD, IOU_TOKEN_ADDRESS: IOU,
    },
  });
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (out += d));
  await vi.waitUntil(() => out.includes("API on"), { timeout: 170_000, interval: 100 }).catch((e) => { throw new Error(`${e}\n${out}`); });
}, 180_000);

afterAll(() => {
  child?.kill("SIGKILL");
  stub.close();
  rmSync(dir, { recursive: true, force: true });
});

it("a transfer older than the order does not pay for it; one made after it does", async () => {
  const db = openDb(dbPath);
  insertOrder(db, {
    id: "o", quoteId: "q", sarraf: sarraf.address, customer: customer.address, direction: "off-ramp", fiat: "TRY",
    usdtAmount: String(AMOUNT), fiatAmount: "4000", status: "QUOTED", createdAt: NOW, updatedAt: NOW,
  });
  const report = async (txHash: string) => {
    const expiresAt = NOW + 300;
    const signature = await customer.signTypedData(
      buildRampActionTypedData({ party: customer.address, orderId: "o", action: "iou-sent", payload: txHash, expiresAt: BigInt(expiresAt) }, CHAIN_ID, GUARD) as never,
    );
    return fetch(`${base}/orders/o/iou-sent`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash, auth: { party: customer.address, expiresAt, signature } }),
    });
  };
  const old = await report(OLD);
  expect([old.status, await old.json()]).toEqual([422, { error: "that transfer is older than the order" }]);
  expect(getOrder(db, "o")!.status).toBe("QUOTED");
  expect((await report(NEW)).status).toBe(200);
  expect(getOrder(db, "o")!.status).toBe("IOU_SENT");
  db.close();
}, 180_000);
