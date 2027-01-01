/**
 * The paid RPC URL carries the API key, and viem errors quote it ("URL: …").
 * Boots the REAL server against a stub RPC that answers healthy, then 429,
 * then a JSON-RPC error echoing its own URL, and calls every route: the key
 * must never appear in a response (body or headers) or in the process output.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildBusinessDetailsTypedData,
  buildDeskAccessTypedData,
  buildFirmQuoteTypedData,
  buildIndicativeRateTypedData,
  buildJoinRequestTypedData,
  buildRampActionTypedData,
  buildHandleActionTypedData,
  buildRampSessionTypedData,
  buildSarrafProfileUpdateTypedData,
  buildShopMarkTypedData,
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  tomanRepPayload,
} from "@dovizir/sdk";
import { openDb, upsertEvents } from "../src/db.js";

const KEY = "LEAKCANARYkey0123456789abcdef";
const ROOT = resolve(__dirname, "..");
const CHAIN_ID = 31337;
const GUARD = "0x3333333333333333333333333333333333333333" as const;
const COLLECTOR = "collector-token-".repeat(3);
const A = (n: number) => `0x${String(n).repeat(40).slice(0, 40)}`;
const sarraf = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const customer = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const maintainer = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");

type Mode = "ok" | "429" | "echo";
let mode: Mode = "ok";
let rpcCalls = 0;
let stub: Server;
let rpcUrl = "";
const children: ChildProcess[] = [];
const dir = mkdtempSync(join(tmpdir(), "rpc-leak-"));

const word = (x: string) => "0x" + x.replace(/^0x/, "").padStart(64, "0");

beforeAll(async () => {
  stub = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      rpcCalls++;
      const m = JSON.parse(body || "{}");
      const send = (status: number, j: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(j));
      };
      if (mode === "429") return send(429, { error: `rate limited for ${rpcUrl}` });
      if (mode === "echo")
        return send(200, { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: `upstream ${rpcUrl} unavailable` } });
      const result =
        m.method === "eth_chainId" ? "0x7a69"
        : m.method === "eth_blockNumber" ? "0x10"
        : m.method === "eth_getLogs" ? []
        : m.method === "eth_getCode" ? "0x"
        // maintainer() returns the maintainer; every other eth_call is "true".
        : m.method === "eth_call" && String(m.params?.[0]?.data ?? "").length === 10 ? word(maintainer.address)
        : m.method === "eth_call" ? word("1")
        : null;
      send(200, { jsonrpc: "2.0", id: m.id, result });
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  rpcUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}/v2/${KEY}`;
});

afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  stub.close();
  rmSync(dir, { recursive: true, force: true });
});

function start(env: Record<string, string>) {
  const out = { text: "", code: null as number | null };
  const child = spawn(resolve(ROOT, "node_modules/.bin/tsx"), ["src/server.ts"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, RPC_URL: rpcUrl, ...env },
  });
  children.push(child);
  child.stdout!.on("data", (d) => (out.text += d));
  child.stderr!.on("data", (d) => (out.text += d));
  child.on("exit", (c) => (out.code = c));
  return out;
}

const until = async (ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out");
};

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });

describe("the paid RPC URL never leaves the process", () => {
  it("startup failure (CHAIN_ID unset, RPC down) logs no key", async () => {
    mode = "429";
    const out = start({ DB_PATH: join(dir, "boot.db"), PORT: "0" });
    await until(() => out.code !== null, 40_000);
    expect(out.code).not.toBe(0);
    expect(out.text).not.toContain(KEY);
  }, 60_000);

  it("every route and the sync loop, with the RPC failing", async () => {
    mode = "ok";
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const dbPath = join(dir, "main.db");
    const out = start({
      DB_PATH: dbPath,
      PORT: String(port),
      CHAIN_ID: String(CHAIN_ID),
      DEPLOYMENTS_DIR: dir,
      SARRAF_PROFILES_PATH: join(dir, "profiles.json"),
      PUSH_SECRETS_FILE: join(dir, "push.env"),
      POLL_INTERVAL_MS: "200",
      DIRECTORY_PEPPER: "p".repeat(32),
      DIRECTORY_ADMIN_TOKEN: "admintoken",
      INDEXER_ENABLE_P2P: "1",
      INDEXER_ENABLE_NOTES: "1",
      FEATURE_DONOR_PLEDGES: "1",
      PROTOCOL_GUARD_ADDRESS: GUARD,
      IOU_TOKEN_ADDRESS: A(1),
      RESERVE_POOL_ADDRESS: A(2),
      MEMBER_REGISTRY_ADDRESS: A(4),
      INSURANCE_FUND_ADDRESS: A(5),
      PAYMASTER_ADDRESS: A(6),
      RECOVERY_MODULE_ADDRESS: A(3),
      RECOVERY_CODE_SENDER: "dev",
      RECOVERY_DEV_OUTBOX: join(dir, "outbox.jsonl"),
      ENTRYPOINT_ADDRESS: A(7),
      BUNDLER_EXECUTOR_ADDRESS: A(8),
      BUNDLER_UTILITY_ADDRESS: A(9),
      TOMAN_DATA_KEY: "cd".repeat(32),
      SARRAF_REQUEST_KEY: "ef".repeat(32),
      MAINTAINER_COLLECTOR_TOKEN: COLLECTOR,
      TOMAN_ESCROW_ADDRESS: A(5).replace(/5/g, "e"),
      // The keeper reads and sends through the failing chain too (an anvil dev key, PUBLIC).
      TOMAN_KEEPER_KEY: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
    });
    await until(() => out.text.includes("API on"));
    // The first pass clears everything from START_BLOCK: seed only after it, or
    // the Certified row can be deleted again (rates then answer 403).
    await until(() => out.text.includes("synced to block"));
    const db = openDb(dbPath);
    upsertEvents(db, [
      { contract: "sarrafRegistry", event: "Certified", blockNumber: 1, blockTime: 1, logIndex: 0, txHash: "0x01", args: { sarraf: sarraf.address.toLowerCase() } },
    ]);
    // A sale linked to escrow deal 1, so the dispute routes read the (failing) chain too.
    db.prepare(
      `INSERT INTO toman_sales (id, customer, rep, sarraf, method, usdt, toman, rate, sarraf_toman, own_toman, to_sarraf_usdt, to_rep_usdt, account, auto, state, escrow_id, escrow_block, parts, created_at, updated_at)
       VALUES ('leak-sale', ?, ?, ?, 'card', '1000000', '290000', '290000', '290000', '0', '1000000', '0', 'a1', 0, 'disputed', '1', 1, '[{"id":0,"usdt":"1000000","toRep":false}]', 1, 1)`,
    ).run(customer.address.toLowerCase(), sarraf.address.toLowerCase(), sarraf.address.toLowerCase());
    db.close();

    const leaks: string[] = [];
    const hit = new Set<string>();
    const asked = new Map<string, [string, string, unknown]>();
    let token: Record<string, string> = {};
    const call = async (method: string, path: string, body?: unknown, who?: string) => {
      hit.add(`${method} ${path.split("?")[0]}`);
      if (who) asked.set(`${method} ${path}`, [method, path, body]);
      const headers: Record<string, string> = { "x-directory-admin": "admintoken" };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (who) headers.authorization = `Bearer ${token[who]}`;
      const r = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await r.text();
      if ((text + JSON.stringify([...r.headers])).includes(KEY)) leaks.push(`${method} ${path} (${mode}) ${r.status} ${text.slice(0, 120)}`);
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: r.status, json };
    };

    const now = () => Math.floor(Date.now() / 1000);
    const S = sarraf.address, C = customer.address;
    const session = async (acct: typeof sarraf) => {
      const ch = await call("POST", "/session/challenge", {});
      const signature = await acct.signTypedData(
        buildRampSessionTypedData({ party: acct.address, purpose: "ramp-read", nonce: ch.json.nonce }, CHAIN_ID, GUARD) as never,
      );
      const r = await call("POST", "/session", { party: acct.address, nonce: ch.json.nonce, signature });
      expect(r.status).toBe(200);
      token[acct.address] = r.json.token;
    };
    await session(sarraf);
    await session(customer);
    await session(maintainer);

    let nonce = 0;
    const action = async (acct: typeof sarraf, orderId: string, act: any, payload: string) => {
      const expiresAt = now() + 100 + nonce++;
      const signature = await acct.signTypedData(
        buildRampActionTypedData({ party: acct.address, orderId, action: act, payload, expiresAt: BigInt(expiresAt) }, CHAIN_ID, GUARD) as never,
      );
      return { party: acct.address, expiresAt, signature };
    };
    const postRate = async () => {
      const rate = { sarraf: S, fiat: "IRR", buyRate: "590000", sellRate: "605000", minUsdt: "1", maxUsdt: "1000000000000", effectiveFrom: now(), nonce: ++nonce };
      const signature = await sarraf.signTypedData(
        buildIndicativeRateTypedData({ ...rate, effectiveFrom: BigInt(rate.effectiveFrom), nonce: BigInt(rate.nonce) }, CHAIN_ID, GUARD),
      );
      return call("POST", "/rates", { rate, signature });
    };
    const rfq = (direction: string) => call("POST", "/rfq", { sarraf: S, customer: C, direction, fiat: "IRR", usdtAmount: "1000000" }, C);
    const quote = async (rfqId: string, direction: "on-ramp" | "off-ramp") => {
      const q = { sarraf: S, customer: C, direction, usdtAmount: "1000000", fiatAmount: "605000", validUntil: now() + 500, quoteId: `0x${String(++nonce).padStart(64, "0")}`, nonce };
      const signature = await sarraf.signTypedData(
        buildFirmQuoteTypedData({ ...q, fiat: undefined, validUntil: BigInt(q.validUntil), quoteId: q.quoteId as `0x${string}`, nonce: BigInt(q.nonce) } as never, CHAIN_ID, GUARD),
      );
      return { q, res: await call("POST", `/rfq/${rfqId}/quote`, { quote: q, signature }) };
    };

    // One off-ramp order, created while healthy, to report an IOU send on.
    expect((await postRate()).status).toBeLessThan(300);
    const r1 = await rfq("off-ramp");
    const { q, res: quoted } = await quote(r1.json.id, "off-ramp");
    expect(quoted.status).toBeLessThan(300);
    const acc = await call("POST", "/orders", { quoteId: q.quoteId }, C);
    expect(acc.status).toBeLessThan(300);
    const orderId: string = acc.json.id;
    const TX = `0x${"ab".repeat(32)}`;

    const sweep = async () => {
      const ts = now();
      for (const p of [
        "/health", "/stats", "/snapshot", `/sarraf/${S}`, `/sarraf/${S}/pnl`, `/sarraf/${S}/insurance`, `/sarraf/${S}/profile`,
        "/sarrafs/certified", `/recovery/history/${C}`, "/serials/pending", `/serials/${word("1")}`,
        "/admin/sarrafs", "/sarraf-logos/nope.png", `/members/${C}/shop`, "/push/key", "/rates", `/rates/${S}/IRR`, "/p2p/orders",
        "/p2p/orders/1", "/p2p/receipts/nope?as=" + C,
      ]) await call("GET", p);
      for (const [p, who] of [
        ["/admin/ops", maintainer.address], [`/member/${C}`, C], [`/member/${C}/activity`, C], [`/member/${C}`, maintainer.address],
        [`/sarraf/${S}/activity`, S], [`/sarraf/${S}/activity`, maintainer.address], ["/rfq", C], [`/rfq/${r1.json.id}`, C],
        ["/orders", C], [`/orders/${orderId}`, C], ["/receipts/nope", C],
      ]) await call("GET", p, undefined, who);

      await call("POST", "/directory/register", { identifier: "+989120000000", wallet: C });
      await call("GET", "/directory/me", undefined, C);
      await call("POST", "/directory/token", {}, C);
      await call("POST", "/directory/resolve", { q: "+989120000000" }, C);
      await call("POST", "/pay/seal", { q: "+989120000000", ref: "0".repeat(32), id: "1", amount: "1000000" }, C);
      await call("POST", "/shop/target", { q: "+989120000000" }, C);
      await call("GET", "/sarraf-slug/s-000000000000");
      await call("GET", "/directory/handle/someone", undefined, maintainer.address);
      {
        const msg = { signer: C as `0x${string}`, account: C as `0x${string}`, handle: "leak-test", action: "claim" as const, issuedAt: BigInt(now()) };
        const signature = await customer.signTypedData(buildHandleActionTypedData(msg, CHAIN_ID, GUARD) as never);
        await call("POST", "/directory/handle", { action: { ...msg, issuedAt: String(msg.issuedAt) }, signature });
      }
      await call("POST", "/serials", { serial: word("2"), payload: "x" });
      // sarraf requests (the public /ask form)
      await call("POST", "/sarraf-requests", { city: "Herat", sarrafName: "Ahmad" });
      await call("GET", "/admin/sarraf-requests", undefined, maintainer.address);
      await call("POST", "/admin/sarraf-requests/000000000000000000000000/contacted", { contacted: true }, maintainer.address);
      await call("DELETE", "/admin/sarraf-requests/000000000000000000000000", undefined, maintainer.address);
      // donor pledges
      await call("POST", "/pledges", { email: "donor@example.com", amountUsd: 5, consent: true });
      await call("GET", "/admin/pledges", undefined, maintainer.address);
      await call("DELETE", "/admin/pledges/1", undefined, maintainer.address);
      // the maintainer app
      await call("GET", "/maintainer/decisions", undefined, maintainer.address);
      await call("GET", "/maintainer/decisions", undefined, C);
      await call("POST", "/maintainer/decisions/nope/ack", {}, maintainer.address);
      await call("POST", "/maintainer/decisions/nope/evidence", {});
      // business details
      {
        const details = { name: "Golestan", address: "1 Ferdowsi Street, Tehran", phone: "+982188123456", since: 2016, website: "https://golestan-rates.com/", telegram: "", instagram: "" };
        const update = { ...details, sarraf: S, action: "set" as const, issuedAt: now() };
        const signature = await sarraf.signTypedData(buildBusinessDetailsTypedData({ ...update, issuedAt: BigInt(update.issuedAt) }, CHAIN_ID, GUARD) as never);
        await call("POST", "/business-details", { update, signature });
        await call("POST", "/business-details/request", { request: { reviewer: maintainer.address, sarraf: S, version: 1, text: "x", issuedAt: now() }, signature });
        await call("POST", "/business-details/seen", { sarraf: S, version: 1 }, maintainer.address);
        for (const who of [S, maintainer.address, C]) await call("GET", `/business-details/${S}`, undefined, who);
      }
      // online shopping
      await call("POST", "/shop/notes", { salt: `0x${"ab".repeat(16)}`, text: "x" }, C);
      await call("GET", "/shop/me", undefined, C);
      // account recovery
      const who = { phone: "+989120000000", email: "a@example.com" };
      const codes = { challenge: "00", ...who, phoneCode: "000000", emailCode: "000000" };
      await call("GET", `/recovery/by-key/${C}`);
      await call("GET", "/recovery/dovizir/config");
      await call("GET", "/recovery/dovizir/contacts", undefined, C);
      await call("POST", "/recovery/dovizir/contacts/start", { account: C, issuedAt: ts, signature: `0x${"11".repeat(65)}`, ...who });
      await call("POST", "/recovery/dovizir/contacts/confirm", codes);
      await call("POST", "/recovery/dovizir/contacts/remove", { account: C, issuedAt: ts, signature: `0x${"11".repeat(65)}` });
      await call("POST", "/recovery/dovizir/start", who);
      await call("POST", "/recovery/dovizir/request", { ...codes, x: word("1"), y: word("2") });
      await call("GET", "/recovery/dovizir/status");
      await call("GET", "/recovery/dovizir/queue", undefined, maintainer.address);
      await call("POST", "/recovery/dovizir/reject", { id: "nope" }, maintainer.address);
      await postRate();
      const r2 = await rfq("on-ramp");
      await quote(r2.json?.id ?? "nope", "on-ramp");
      await call("POST", "/orders", { quoteId: q.quoteId }, C);
      const ih = await call("POST", `/orders/${orderId}/iou-sent`, { txHash: TX, auth: await action(customer, orderId, "iou-sent", TX) });
      for (const sub of ["bank", "receipt", "confirm", "reject"])
        await call("POST", `/orders/${orderId}/${sub}`, { auth: await action(sarraf, orderId, sub, ""), sarrafBank: "x", mime: "image/png", dataBase64: "eA==" });
      await call("POST", "/receipts/nope/token", { auth: await action(sarraf, orderId, "receipt-read", "") }, C);

      const sig = `0x${"11".repeat(65)}`;
      const join = { account: C, sarraf: S, name: "c", issuedAt: ts };
      await call("POST", "/members/join", { request: join, signature: await customer.signTypedData(buildJoinRequestTypedData({ ...join, issuedAt: BigInt(ts) }, CHAIN_ID, GUARD) as never) });
      const mark = { sarraf: S, member: C, shop: true, issuedAt: ts };
      await call("POST", "/members/shop", { mark, signature: await sarraf.signTypedData(buildShopMarkTypedData({ ...mark, issuedAt: BigInt(ts) }, CHAIN_ID, GUARD) as never) });
      const access = { sarraf: S, purpose: "members-queue" as const, issuedAt: ts };
      await call("POST", "/members/queue", { access, signature: await sarraf.signTypedData(buildDeskAccessTypedData({ ...access, issuedAt: BigInt(ts) }, CHAIN_ID, GUARD) as never) });
      const update = { sarraf: S, name: "Desk", logo: "", listed: true, issuedAt: ts };
      await call("POST", "/admin/sarraf-profile", { update, signature: await maintainer.signTypedData(buildSarrafProfileUpdateTypedData({ ...update, issuedAt: BigInt(ts) }, CHAIN_ID, GUARD) as never) });
      await call("POST", "/members/join", { request: join, signature: sig });

      // toman through representatives (signed writes verify through the failing chain)
      const check = { sarraf: S, member: C, name: "Sara", method: "in-person" as const, issuedAt: ts };
      await call("POST", "/toman/names", { check, signature: await sarraf.signTypedData(buildNameCheckTypedData({ ...check, issuedAt: BigInt(ts) }, CHAIN_ID, GUARD) as never) });
      await call("GET", "/toman/names/me", undefined, C);
      await call("GET", `/toman/names/${C}`, undefined, S);
      await call("GET", "/toman/settings");
      await call("POST", "/admin/toman-settings", {
        settings: {},
        issuedAt: ts,
        signature: await maintainer.signTypedData(buildTomanActionTypedData({ party: maintainer.address, subject: "toman", action: "settings", payload: "{}", issuedAt: BigInt(ts) }, CHAIN_ID, GUARD) as never),
      });
      const terms = { kind: "shop" as const, ceiling: "1000", workingAmount: "0", pays: ["card" as const], receives: ["cash" as const], commissionBps: 10, paused: false };
      await call("POST", "/toman/reps", {
        appoint: { sarraf: S, representative: C, ...terms, issuedAt: ts },
        signature: await sarraf.signTypedData(buildTomanActionTypedData({ party: S as `0x${string}`, subject: C.toLowerCase(), action: "appoint", payload: tomanRepPayload(terms), issuedAt: BigInt(ts) }, CHAIN_ID, GUARD) as never),
      });
      await call("GET", "/toman/reps", undefined, S);
      await call("GET", "/toman/rep", undefined, C);
      await call("POST", "/toman/rep/self", { open: true }, C);
      await call("POST", "/toman/rep/accept-pos", { issuedAt: ts, signature: sig }, C);
      await call("POST", "/toman/rep/accounts", { bank: "melli", kind: "business", receives: true, pays: true }, C);
      await call("DELETE", "/toman/rep/accounts/nope", undefined, C);
      await call("GET", `/toman/reps/${C}/ledger`, undefined, S);
      await call("POST", `/toman/reps/${C}/ledger`, { entries: [{ kind: "handover-confirmed", amount: "1", ref: "x" }] }, S);
      const lsign = { party: S as `0x${string}`, representative: C as `0x${string}`, entries: [`0x${"ab".repeat(32)}` as `0x${string}`], issuedAt: BigInt(ts) };
      await call("POST", `/toman/reps/${C}/ledger/sign`, { hashes: lsign.entries, issuedAt: ts, signature: await sarraf.signTypedData(buildTomanLedgerSignTypedData(lsign, CHAIN_ID, GUARD) as never) }, S);
      await call("GET", `/toman/reps/${C}/audit`, undefined, maintainer.address);
      await call("POST", `/toman/reps/${C}/settle`, {}, S);
      await call("GET", "/toman/deals/nope", undefined, C);
      await call("GET", "/toman/deals/nope/card", undefined, S);
      // flow 1, the QR sale (its escrow reads go through the failing chain)
      await call("GET", "/toman/rep/code", undefined, C);
      await call("GET", "/toman/sale/terms?method=card", undefined, C);
      await call("POST", "/toman/sales", { rep: "nope-nope-nope", usdt: "1000000", method: "card", card: { card: "6037991234567893", holder: "X" } }, C);
      await call("GET", "/toman/sales", undefined, C);
      await call("GET", "/toman/sales/nope", undefined, C);
      await call("POST", "/toman/sales/nope/answer", { accept: true }, C);
      await call("POST", "/toman/sales/nope/sync", { txHash: `0x${"ab".repeat(32)}` }, C);
      await call("GET", "/toman/sales/nope/card", undefined, S);
      await call("POST", "/toman/sales/nope/receipt", { image: "data:image/png;base64,AAAA", code: "123", codeLabel: "x" }, C);
      await call("GET", "/toman/sales/nope/receipt", undefined, C);
      // flow 2, buying at a representative, and settling (the float and hawala reads go through the failing chain)
      await call("GET", "/toman/purchase/terms?way=cash&rep=nope-nope-nope", undefined, C);
      await call("GET", "/toman/purchase/terms?way=cash", undefined, C);
      await call("POST", "/toman/purchases", { usdt: "1000000", way: "cash" }, C);
      await call("POST", "/toman/purchases", { rep: "nope-nope-nope", usdt: "1000000", way: "cash" }, C);
      await call("POST", "/toman/purchases/claim", { code: "nope-nope-nope" }, C);
      await call("GET", "/toman/purchases", undefined, C);
      await call("GET", "/toman/purchases/nope", undefined, C);
      await call("POST", "/toman/purchases/nope/answer", { accept: false }, C);
      await call("POST", "/toman/purchases/nope/cancel", {}, C);
      await call("POST", "/toman/purchases/nope/sync", { txHash: `0x${"ab".repeat(32)}` }, C);
      await call("POST", "/toman/purchases/nope/paid", {}, C);
      await call("POST", "/toman/purchases/nope/received", {}, C);
      await call("POST", "/toman/purchases/nope/sent-back", { code: "123", codeLabel: "x" }, C);
      await call("GET", "/toman/purchases/nope/receipt/customer", undefined, C);
      // Flows 3 and 4: large orders.
      await call("GET", "/toman/order/terms", undefined, C);
      await call("POST", "/toman/orders", { direction: "sell", usdt: "1000000", accounts: [{ sheba: "IR820540102680020817909002", holder: "X" }] }, C);
      await call("GET", "/toman/orders", undefined, C);
      await call("GET", "/toman/orders/nope", undefined, C);
      await call("POST", "/toman/orders/nope/cancel", {}, C);
      await call("POST", "/toman/orders/nope/decline", {}, S);
      await call("GET", "/toman/orders/nope/plan", undefined, S);
      await call("POST", "/toman/orders/nope/quote", { rate: "290000", workingDays: 1 }, S);
      await call("POST", "/toman/orders/nope/reassign", { idx: 0 }, S);
      await call("POST", "/toman/orders/nope/sync", { txHash: `0x${"ab".repeat(32)}` }, C);
      await call("POST", "/toman/orders/nope/parts/0/answer", { accept: true }, S);
      await call("GET", "/toman/orders/nope/parts/0/pay-to", undefined, S);
      await call("POST", "/toman/orders/nope/parts/0/receipt", { image: "data:image/png;base64,AAAA", code: "123", codeLabel: "x" }, C);
      await call("GET", "/toman/orders/nope/parts/0/receipt", undefined, C);
      await call("POST", "/toman/orders/nope/parts/0/received", { nameMatches: true }, S);
      await call("GET", "/toman/rep/peers", undefined, C);
      await call("POST", `/toman/reps/${C}/handovers`, { amount: "1", account: "x", method: "pol", to: "sarraf", image: "data:image/png;base64,AAAA", code: "123", codeLabel: "x" }, C);
      await call("GET", "/toman/handovers", undefined, S);
      await call("GET", "/toman/handovers/nope/receipt", undefined, S);
      await call("POST", "/toman/handovers/nope/confirm", {}, S);
      await call("POST", "/toman/handovers/nope/not-arrived", {}, S);
      await call("POST", `/toman/reps/${C}/hawala/quote`, { amount: "1" }, C);
      await call("POST", `/toman/reps/${C}/hawala`, { txHash: `0x${"ab".repeat(32)}` }, C);
      await call("GET", `/toman/reps/${C}/float`, undefined, S);
      await call("POST", `/toman/reps/${C}/float/sync`, { txHash: `0x${"ab".repeat(32)}` }, S);
      // Stage 5: disputes, evidence, the judge's decision, the signed split, the evidence file.
      await call("GET", "/toman/disputes", undefined, C);
      await call("GET", "/toman/disputes", undefined, S);
      await call("GET", "/toman/judging", undefined, S);
      await call("GET", "/toman/disputes/1/0", undefined, C);
      await call("POST", "/toman/disputes/1/0/sync", {}, C);
      await call("POST", "/toman/disputes/1/0/evidence", { text: "the toman never arrived" }, C);
      await call("GET", "/toman/disputes/1/0/evidence/nope", undefined, C);
      await call("GET", "/toman/disputes/1/0/receipt/0", undefined, S);
      await call("POST", "/toman/disputes/1/0/decision", { toPayee: "1", text: "the statement line shows it arrived" }, S);
      await call("POST", "/toman/disputes/1/0/split", { toPayee: "1", signature: `0x${"ab".repeat(65)}` }, C);
      await call("POST", "/toman/disputes/1/0/not-received", { reason: 1, signature: `0x${"ab".repeat(65)}` }, C);
      await call("GET", "/toman/disputes/1/0/pdf", undefined, C);
      await call("GET", "/toman/answers", undefined, C);
      await call("GET", `/toman/waiting/${C}`);

      const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } };
      await call("POST", "/push/subscribe", sub, C);
      await call("DELETE", "/push/subscribe", { endpoint: sub.endpoint }, C);
      await call("POST", "/p2p/orders/1/bank", { as: C });
      await call("POST", "/p2p/orders/1/receipt", { as: C });
      await call("POST", "/p2p/orders/1/notes", { as: C });
      await call("POST", "/session", "{not json");
      return ih;
    };

    // The maintainer read is cached after its first success, so the failing
    // modes also cover "maintainer known, every other chain read failing".
    for (const m of ["429", "echo"] as Mode[]) {
      mode = m;
      const before = rpcCalls;
      const errorsBefore = out.text.split("sync error").length;
      await sweep();
      expect(rpcCalls).toBeGreaterThan(before);
      await until(() => out.text.split("sync error").length > errorsBefore);
    }

    // On every route that took a session, the collector's token is worth as little as a made-up one. Besides the
    // open checks it may ask for the details of a sarraf that has one (this one has none: 404).
    const may: Record<string, number> = { "GET /maintainer/decisions": 200, [`GET /business-details/${S}`]: 404 };
    token = { collector: COLLECTOR, nobody: "n".repeat(48) };
    expect(asked.size).toBeGreaterThan(80);
    for (const [name, [method, path, body]] of [...asked]) {
      const [collector, nobody] = [await call(method, path, body, "collector"), await call(method, path, body, "nobody")];
      expect([name, nobody.status >= 400]).toEqual([name, true]);
      expect([name, collector.status]).toEqual([name, may[name] ?? nobody.status]);
    }

    expect(leaks).toEqual([]);
    expect(out.text).toContain("sync error");
    expect(out.text).not.toContain(KEY);
    expect(out.code).toBeNull();

    // Every declared route was called (a new route must be added here).
    const declared: string[] = [];
    for (const f of readdirSync(resolve(ROOT, "src")))
      for (const m of readFileSync(resolve(ROOT, "src", f), "utf8").matchAll(/\bapp\.(get|post|put|delete)\("([^"]+)"/g))
        declared.push(`${m[1].toUpperCase()} ${m[2]}`);
    const missed = declared.filter((d) => {
      const re = new RegExp(`^${d.replace(/:\w+/g, "[^/]+")}$`);
      return ![...hit].some((h) => re.test(h));
    });
    expect(missed).toEqual([]);
  }, 180_000);
});
