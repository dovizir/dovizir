// Web push: subscriptions need the read session, endpoints are SSRF-checked,
// order/chain events fan out to every device of the right party, payloads
// carry no PII, dead subscriptions are pruned, and sends never block a request.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createECDH, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import webpush from "web-push";
import {
  buildFirmQuoteTypedData,
  buildJoinRequestTypedData,
  buildRampActionTypedData,
  buildRampSessionTypedData,
  randomQuoteId,
  rampBankPayload,
  type RampAuthAction,
} from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { initRampSchema, insertOrder } from "../src/ramp-store.js";
import { registerRampRoutes } from "../src/ramp-routes.js";
import { initMembersSchema, registerMembersRoutes } from "../src/members.js";
import { pushChainEvents } from "../src/sync.js";
import {
  CHAIN_PUSH_MAX_AGE_S,
  checkEndpoint,
  createPushService,
  initPushSchema,
  isPrivateIp,
  loadOrCreateVapid,
  MAX_SUBS_PER_ACCOUNT,
  pushPayload,
  registerPushRoutes,
  subscriptionsOf,
  type PushSender,
} from "../src/push.js";
import type { IndexedEvent } from "../src/types.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const NOW = 1_800_000_000;
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const customer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const BANK = "IR12 0570 0000 1234 5678 9012 34 Sara Ahmadi";

const keys = () => ({
  p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
  auth: randomBytes(16).toString("base64url"),
});
const fcm = (n: number | string) => `https://fcm.googleapis.com/fcm/send/device-${n}`;

type Sent = { endpoint: string; payload: string; opts: { TTL: number; urgency: string } };

function setup(o: { sender?: PushSender; publicKey?: string | null } = {}) {
  const db = openDb(":memory:");
  initRampSchema(db);
  initMembersSchema(db);
  initPushSchema(db);
  const sent: Sent[] = [];
  const sender: PushSender =
    o.sender ??
    (async (sub, payload, opts) => {
      sent.push({ endpoint: sub.endpoint, payload, opts });
      return { statusCode: 201 };
    });
  const push = createPushService({ db, sender, now: () => NOW, backoffMs: [0, 0] });
  const app = Fastify();
  const chain = { verifyTypedData: (x: any) => verifyTypedData(x) }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const { reader } = registerRampRoutes(app, {
    db, chainId: CHAIN, guard: GUARD, chain, now: () => NOW,
    isCertified: (a) => a === sarraf.address.toLowerCase(),
    notify: push.notify,
  });
  registerMembersRoutes(app, { db, chainId: CHAIN, guard: GUARD, chain, now: () => NOW, notify: push.notify });
  registerPushRoutes(app, { db, reader, publicKey: o.publicKey === undefined ? "BPUBLIC" : o.publicKey, now: () => NOW });
  return { app, db, push, sent };
}

async function login(app: ReturnType<typeof setup>["app"], signer: PrivateKeyAccount) {
  const { nonce } = (await app.inject({ method: "POST", url: "/session/challenge" })).json();
  const signature = await signer.signTypedData(
    buildRampSessionTypedData({ party: signer.address, purpose: "ramp-read", nonce }, CHAIN, GUARD) as never,
  );
  const r = await app.inject({ method: "POST", url: "/session", payload: { party: signer.address, nonce, signature } });
  expect(r.statusCode).toBe(200);
  return { authorization: `Bearer ${r.json().token}` };
}

async function rampAuth(signer: PrivateKeyAccount, orderId: string, action: RampAuthAction, payload: string) {
  const expiresAt = NOW + 300;
  const signature = await signer.signTypedData(
    buildRampActionTypedData({ party: signer.address, orderId, action, payload, expiresAt: BigInt(expiresAt) }, CHAIN, GUARD) as never,
  );
  return { party: signer.address, expiresAt, signature };
}

const subscribe = (app: ReturnType<typeof setup>["app"], headers: Record<string, string>, endpoint: string, extra = {}) =>
  app.inject({ method: "POST", url: "/push/subscribe", headers, payload: { endpoint, keys: keys(), ...extra } });

describe("push subscriptions: auth", () => {
  it("needs the read session (401), and only for the session's own account (403)", async () => {
    const { app, db } = setup();
    expect((await subscribe(app, {}, fcm(1))).statusCode).toBe(401);
    expect((await subscribe(app, { authorization: "Bearer nope" }, fcm(1))).statusCode).toBe(401);
    const h = await login(app, customer);
    expect((await subscribe(app, h, fcm(1), { account: stranger.address })).statusCode).toBe(403);
    expect((await subscribe(app, h, fcm(1), { account: customer.address })).statusCode).toBe(201);
    expect(subscriptionsOf(db, customer.address)).toHaveLength(1);

    // DELETE: 401 without a session, 403 for someone else's device, 200 for one's own.
    const del = (headers: Record<string, string>) =>
      app.inject({ method: "DELETE", url: "/push/subscribe", headers, payload: { endpoint: fcm(1) } });
    expect((await del({})).statusCode).toBe(401);
    expect((await del(await login(app, stranger))).statusCode).toBe(403);
    const ok = await del(h);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().removed).toBe(true);
    expect(subscriptionsOf(db, customer.address)).toHaveLength(0);
  });

  it("rejects malformed keys", async () => {
    const { app } = setup();
    const h = await login(app, customer);
    const r = await app.inject({
      method: "POST", url: "/push/subscribe", headers: h,
      payload: { endpoint: fcm(1), keys: { p256dh: "short", auth: "x" } },
    });
    expect(r.statusCode).toBe(400);
  });

  it("GET /push/key serves the public key, 503 while push is off", async () => {
    expect((await setup().app.inject({ method: "GET", url: "/push/key" })).json().publicKey).toBe("BPUBLIC");
    const off = setup({ publicKey: null });
    expect((await off.app.inject({ method: "GET", url: "/push/key" })).statusCode).toBe(503);
    expect((await subscribe(off.app, await login(off.app, customer), fcm(1))).statusCode).toBe(503);
  });
});

describe("push subscriptions: cap + dedup", () => {
  it(`keeps at most ${MAX_SUBS_PER_ACCOUNT} per account (newest win) and dedups by endpoint`, async () => {
    const { app, db } = setup();
    const h = await login(app, customer);
    for (let i = 0; i < 7; i++) expect((await subscribe(app, h, fcm(i))).statusCode).toBe(201);
    const rows = subscriptionsOf(db, customer.address).map((r) => r.endpoint);
    expect(rows).toHaveLength(MAX_SUBS_PER_ACCOUNT);
    expect(rows).not.toContain(fcm(0));
    expect(rows).toContain(fcm(6));
    // Re-subscribing the same browser is one row, not two.
    await subscribe(app, h, fcm(6));
    expect(subscriptionsOf(db, customer.address)).toHaveLength(MAX_SUBS_PER_ACCOUNT);
    // The cap is per account: another account is unaffected.
    const hs = await login(app, stranger);
    await subscribe(app, hs, fcm("s"));
    expect(subscriptionsOf(db, stranger.address)).toHaveLength(1);
    // The same endpoint offered by someone else is NOT moved (binding, see below).
    expect((await subscribe(app, hs, fcm(6))).statusCode).toBe(409);
    expect(subscriptionsOf(db, customer.address).map((r) => r.endpoint)).toContain(fcm(6));
    expect(subscriptionsOf(db, stranger.address)).toHaveLength(1);
  });
});

describe("push subscriptions: SSRF", () => {
  const bad = [
    "http://fcm.googleapis.com/fcm/send/x", // not https
    "https://127.0.0.1/x",
    "https://10.0.0.5/x",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/x",
    "https://[fd00::1]/x",
    "https://2130706433/x", // 127.0.0.1 as a decimal
    "https://0x7f000001/x",
    "https://localhost/x",
    "https://indexer.internal/x",
    "https://fcm.googleapis.com:8443/x", // non-default port
    "https://user:pw@fcm.googleapis.com/x", // credentials
    "https://evil.example.com/x", // not a push service
    "https://fcm.googleapis.com.evil.com/x", // suffix trick
    "file:///etc/passwd",
    "not a url",
  ];
  it("refuses every non-push, private or odd endpoint at subscribe time", async () => {
    const { app, db } = setup();
    const h = await login(app, customer);
    for (const e of bad) {
      const r = await subscribe(app, h, e);
      expect(r.statusCode, e).toBe(400);
    }
    expect(subscriptionsOf(db, customer.address)).toHaveLength(0);
  });

  it("accepts the real browser push services", () => {
    for (const e of [
      fcm("abc"),
      "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
      "https://web.push.apple.com/QGuQyavXutnMH",
    ])
      expect(checkEndpoint(e), e).toBeNull();
    // "*" lifts the host list but never the private-address rules.
    expect(checkEndpoint("https://push.example.org/x", "*")).toBeNull();
    expect(checkEndpoint("https://192.168.1.1/x", "*")).not.toBeNull();
  });

  it("classifies resolved addresses (the send agent's DNS guard)", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1"])
      expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["142.250.185.10", "2a00:1450:4001:80b::200a", "8.8.8.8"]) expect(isPrivateIp(ip), ip).toBe(false);
  });
});

describe("push triggers: order flow fan-out", () => {
  it("each step pushes the other party, on every device, with no PII", async () => {
    const { app, push, sent } = setup();
    const hc = await login(app, customer);
    const hs = await login(app, sarraf);
    await subscribe(app, hc, fcm("c1"));
    await subscribe(app, hc, fcm("c2"));
    await subscribe(app, hs, fcm("desk"));

    // RFQ → desk
    const rfq = await app.inject({
      method: "POST", url: "/rfq", headers: hc,
      payload: { sarraf: sarraf.address, customer: customer.address, direction: "on-ramp", fiat: "IRR", usdtAmount: "1000000" },
    });
    expect(rfq.statusCode).toBe(201);
    const rfqId = rfq.json().id;
    // Quote → customer
    const quote = {
      sarraf: sarraf.address, customer: customer.address, direction: "on-ramp" as const,
      usdtAmount: "1000000", fiatAmount: "987654321", validUntil: BigInt(NOW + 600), quoteId: randomQuoteId(), nonce: 1n,
    };
    const qsig = await sarraf.signTypedData(buildFirmQuoteTypedData(quote, CHAIN, GUARD));
    expect((await app.inject({
      method: "POST", url: `/rfq/${rfqId}/quote`,
      payload: { quote: { ...quote, validUntil: NOW + 600, nonce: 1 }, signature: qsig },
    })).statusCode).toBe(201);
    // Accept → desk
    const ord = await app.inject({ method: "POST", url: "/orders", headers: hc, payload: { quoteId: quote.quoteId, customerBank: BANK } });
    expect(ord.statusCode).toBe(201);
    const id = ord.json().id;
    // Bank details → customer
    expect((await app.inject({
      method: "POST", url: `/orders/${id}/bank`,
      payload: { sarrafBank: BANK, auth: await rampAuth(sarraf, id, "bank", rampBankPayload({ sarrafBank: BANK })) },
    })).statusCode).toBe(200);
    // Receipt → desk
    const sha = "0x" + createHash("sha256").update(PNG).digest("hex");
    expect((await app.inject({
      method: "POST", url: `/orders/${id}/receipt`,
      payload: { mime: "image/png", dataBase64: PNG.toString("base64"), auth: await rampAuth(customer, id, "receipt", sha) },
    })).statusCode).toBe(201);
    // Confirm → customer (settled)
    expect((await app.inject({
      method: "POST", url: `/orders/${id}/confirm`, payload: { auth: await rampAuth(sarraf, id, "confirm", "") },
    })).statusCode).toBe(200);

    await push.idle();
    const to = (e: string) => sent.filter((s) => s.endpoint === e).map((s) => JSON.parse(s.payload));
    expect(to(fcm("desk"))).toEqual([
      { t: "desk-rfq", id: rfqId },
      { t: "desk-accepted", id },
      { t: "desk-receipt", id },
    ]);
    const customerSeen = [{ t: "quote", id: rfqId }, { t: "bank", id }, { t: "settled", id }];
    expect(to(fcm("c1"))).toEqual(customerSeen);
    expect(to(fcm("c2"))).toEqual(customerSeen);

    // No PII: only {t, id}; no amount, bank text, name or address anywhere.
    for (const s of sent) {
      expect(Object.keys(JSON.parse(s.payload)).sort()).toEqual(["id", "t"]);
      for (const secret of ["1000000", "987654321", "IR12", "Sara", "IRR", customer.address.slice(2).toLowerCase(), sarraf.address.slice(2).toLowerCase()])
        expect(s.payload.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });

  it("a desk rejection tells the customer; a customer cancel tells the desk", async () => {
    const { app, push, sent, db } = setup();
    await subscribe(app, await login(app, customer), fcm("c"));
    await subscribe(app, await login(app, sarraf), fcm("d"));
    const mk = (n: number) => {
      const oid = crypto.randomUUID();
      insertOrder(db, {
        id: oid, quoteId: `q${n}`, sarraf: sarraf.address.toLowerCase(), customer: customer.address.toLowerCase(),
        direction: "on-ramp", fiat: "IRR", usdtAmount: "1", fiatAmount: "1", status: "QUOTED", createdAt: NOW, updatedAt: NOW,
      });
      return oid;
    };
    const a = mk(1);
    const b = mk(2);
    await app.inject({ method: "POST", url: `/orders/${a}/reject`, payload: { auth: await rampAuth(sarraf, a, "reject", "") } });
    await app.inject({ method: "POST", url: `/orders/${b}/reject`, payload: { auth: await rampAuth(customer, b, "reject", "") } });
    await push.idle();
    expect(sent.map((s) => [s.endpoint, JSON.parse(s.payload)])).toEqual([
      [fcm("c"), { t: "rejected", id: a }],
      [fcm("d"), { t: "desk-rejected", id: b }],
    ]);
  });

  it("a join request pushes the desk", async () => {
    const { app, push, sent } = setup();
    await subscribe(app, await login(app, sarraf), fcm("d"));
    const request = { account: customer.address, sarraf: sarraf.address, name: "Sara", issuedAt: BigInt(NOW) };
    const signature = await customer.signTypedData(buildJoinRequestTypedData(request, CHAIN, GUARD) as never);
    const r = await app.inject({ method: "POST", url: "/members/join", payload: { request: { ...request, issuedAt: String(NOW) }, signature } });
    expect(r.statusCode).toBe(201);
    await push.idle();
    expect(sent.map((s) => s.payload)).toEqual([JSON.stringify({ t: "desk-join" })]);
  });

  it("the request path never waits on a send", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app, push } = setup({ sender: async () => (await gate, { statusCode: 201 }) });
    await subscribe(app, await login(app, sarraf), fcm("d"));
    const r = await app.inject({
      method: "POST", url: "/rfq", headers: await login(app, customer),
      payload: { sarraf: sarraf.address, customer: customer.address, direction: "on-ramp", fiat: "IRR", usdtAmount: "1" },
    });
    expect(r.statusCode).toBe(201); // answered while the push is still hanging
    expect(push.stats().inFlight + push.stats().queued).toBe(1);
    release();
    await push.idle();
    expect(push.stats().sent).toBe(1);
  });
});

describe("push triggers: chain events", () => {
  const ev = (contract: IndexedEvent["contract"], event: string, args: Record<string, string>, logIndex = 0, blockTime = NOW): IndexedEvent => ({
    contract, event, args, logIndex, blockTime, blockNumber: 1, txHash: "0xabc",
  });

  it("MemberAdded → joined, once per log, fresh only; recovery is not sent from here", async () => {
    const { app, push, sent } = setup();
    await subscribe(app, await login(app, customer), fcm("c"));
    const who = customer.address.toLowerCase();
    const batch = [
      ev("memberRegistry", "MemberAdded", { member: who, sarraf: sarraf.address.toLowerCase() }, 0),
      ev("memberRegistry", "MemberAdded", { member: who }, 1, NOW - CHAIN_PUSH_MAX_AGE_S - 1), // old: silent
      ev("recoveryModule", "RecoveryInitiated", { account: who, readyAt: "1" }, 2), // recovery-alerts.ts owns this
    ];
    pushChainEvents(batch, push.notify, NOW);
    pushChainEvents(batch, push.notify, NOW); // the reorg window re-scans the same logs
    await push.idle();
    expect(sent.map((s) => JSON.parse(s.payload))).toEqual([{ t: "joined" }]);
    expect(sent[0].opts.urgency).toBe("normal");
  });
});

describe("push delivery: pruning + retry", () => {
  it("prunes 404/410, retries 5xx/network errors, drops other 4xx", async () => {
    const calls: Record<string, number> = {};
    const sender: PushSender = async (sub) => {
      const n = (calls[sub.endpoint] = (calls[sub.endpoint] ?? 0) + 1);
      if (sub.endpoint === fcm("gone")) throw Object.assign(new Error("gone"), { statusCode: 410 });
      if (sub.endpoint === fcm("missing")) throw Object.assign(new Error("nf"), { statusCode: 404 });
      if (sub.endpoint === fcm("flaky") && n < 3) throw Object.assign(new Error("boom"), n === 1 ? { statusCode: 503 } : {});
      if (sub.endpoint === fcm("bad")) throw Object.assign(new Error("bad"), { statusCode: 400 });
      return { statusCode: 201 };
    };
    const { app, db, push } = setup({ sender });
    const h = await login(app, customer);
    for (const e of ["gone", "missing", "flaky", "bad", "ok"]) await subscribe(app, h, fcm(e));
    push.notify(customer.address, "settled", "o-1");
    await push.idle();
    const left = subscriptionsOf(db, customer.address).map((r) => r.endpoint).sort();
    expect(left).toEqual([fcm("bad"), fcm("flaky"), fcm("ok")].sort());
    expect(calls[fcm("flaky")]).toBe(3);
    expect(calls[fcm("bad")]).toBe(1);
    expect(push.stats()).toMatchObject({ sent: 2, pruned: 2, dropped: 1 });
  });

  it("an unknown account or a throwing store never breaks notify()", () => {
    const { push, db } = setup();
    expect(() => push.notify("0x0000000000000000000000000000000000000001", "settled", "x")).not.toThrow();
    db.close();
    expect(() => push.notify(customer.address, "settled", "x")).not.toThrow();
  });
});

describe("push payload + encryption", () => {
  it("payload is a type and a safe id only", () => {
    expect(pushPayload("settled", "8c1f-uuid")).toBe('{"t":"settled","id":"8c1f-uuid"}');
    expect(pushPayload("settled", "../../evil?x=1")).toBe('{"t":"settled"}');
    expect(pushPayload("recovery")).toBe('{"t":"recovery"}');
    // A toman reminder carries its deadline, and nothing else.
    expect(pushPayload("toman-answer", "7-0", 1_800_000_000)).toBe('{"t":"toman-answer","id":"7-0","at":1800000000}');
    expect(pushPayload("toman-answer", "7-0", Number.NaN)).toBe('{"t":"toman-answer","id":"7-0"}');
  });

  it("is sent aes128gcm-encrypted and VAPID-signed (RFC 8291/8292)", () => {
    const vapid = webpush.generateVAPIDKeys();
    const payload = pushPayload("settled", "abc");
    const req = webpush.generateRequestDetails({ endpoint: fcm("x"), keys: keys() }, payload, {
      vapidDetails: { subject: "https://dovizir.com", ...vapid },
      contentEncoding: "aes128gcm",
      TTL: 60,
    });
    expect(req.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(String(req.headers.Authorization)).toMatch(/^vapid t=.+, k=/);
    expect(Buffer.from(req.body as Buffer).toString("latin1")).not.toContain("settled");
  });
});

describe("VAPID keys", () => {
  it("are generated once into the secrets file (mode 600), keeping what is there", () => {
    const dir = mkdtempSync(join(tmpdir(), "vapid-"));
    const f = join(dir, "indexer-secrets.env");
    writeFileSync(f, "DIRECTORY_PEPPER=abc\nDIRECTORY_ADMIN_TOKEN=def", { mode: 0o600 });
    const k1 = loadOrCreateVapid(f, {});
    const k2 = loadOrCreateVapid(f, {});
    expect(k2).toEqual(k1);
    const text = readFileSync(f, "utf8");
    expect(text).toContain("DIRECTORY_PEPPER=abc\nDIRECTORY_ADMIN_TOKEN=def\n");
    expect(text).toContain(`VAPID_PUBLIC_KEY=${k1.publicKey}`);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    // A fresh file is created 600 too; env wins over the file.
    const g = join(dir, "new.env");
    loadOrCreateVapid(g, {});
    expect(statSync(g).mode & 0o777).toBe(0o600);
    expect(loadOrCreateVapid(g, { VAPID_PUBLIC_KEY: "P", VAPID_PRIVATE_KEY: "S" })).toEqual({ publicKey: "P", privateKey: "S" });
  });
});

// ---- verify/v1-rc1-offchain review findings ----
describe("push review: DNS-guard IPv6 forms that embed IPv4", () => {
  it("refuses v4-compatible, SIIT, 6to4, Teredo and documentation addresses", () => {
    for (const ip of [
      "::127.0.0.1", "::7f00:1", "::a00:1", // deprecated IPv4-compatible
      "::ffff:0:127.0.0.1", // SIIT
      "2002:7f00:1::1", "2002:a9fe:a9fe::", // 6to4 around 127.0.0.1 / 169.254.169.254
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
      "2001:db8::1", "fec0::1", "100::1",
      "0:0:0:0:0:ffff:7f00:1", "198.51.100.7", "203.0.113.9",
    ])
      expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["2002:808:808::1", "2a00:1450:4001:80b::200a", "2607:f8b0:4005:80a::200e"])
      expect(isPrivateIp(ip), ip).toBe(false);
  });
});

describe("push review: subscription storage is bounded", () => {
  function routes(o: { subscribeRate?: { burst: number; perSecond: number }; maxTotal?: number }) {
    const db = openDb(":memory:");
    initPushSchema(db);
    const app = Fastify();
    // Every request is a different throwaway account (sessions are cheap).
    let n = 0;
    const reader = (req: { headers: Record<string, unknown> }) =>
      typeof req.headers["x-who"] === "string" ? req.headers["x-who"] : `0x${(++n).toString(16).padStart(40, "0")}`;
    registerPushRoutes(app, { db, reader, publicKey: "BPUBLIC", now: () => NOW, ...o });
    return { app, db };
  }
  const sub = (app: ReturnType<typeof routes>["app"], i: number, ip = "203.0.113.1", who?: string) =>
    app.inject({
      method: "POST", url: "/push/subscribe", remoteAddress: ip, headers: who ? { "x-who": who } : {},
      payload: { endpoint: fcm(`spray-${i}`), keys: keys() },
    });

  it("rate-limits subscribe per client IP (key spraying)", async () => {
    const { app, db } = routes({ subscribeRate: { burst: 3, perSecond: 0.0001 } });
    for (let i = 0; i < 3; i++) expect((await sub(app, i)).statusCode).toBe(201);
    expect((await sub(app, 3)).statusCode).toBe(429);
    expect((await sub(app, 4, "198.18.0.9")).statusCode).toBe(201); // another IP has its own bucket
    expect((db.prepare("SELECT count(*) AS n FROM push_subscriptions").get() as { n: number }).n).toBe(4);
  });

  it("refuses NEW endpoints past the table cap (re-subscribing a known one still works)", async () => {
    const { app } = routes({ maxTotal: 2, subscribeRate: { burst: 100, perSecond: 1 } });
    const owner = `0x${"ab".repeat(20)}`;
    expect((await sub(app, 0)).statusCode).toBe(201);
    expect((await sub(app, 1, undefined, owner)).statusCode).toBe(201);
    expect((await sub(app, 2)).statusCode).toBe(503);
    expect((await sub(app, 1, undefined, owner)).statusCode).toBe(201);
  });
});

describe("push review: join-request push flood", () => {
  it("a burst of join requests from throwaway keys pushes the desk once per window", async () => {
    const { app, push, sent } = setup();
    await subscribe(app, await login(app, sarraf), fcm("d"));
    for (let i = 0; i < 5; i++) {
      const k = privateKeyToAccount(`0x${(i + 1).toString(16).padStart(64, "0")}` as `0x${string}`);
      const request = { account: k.address, sarraf: sarraf.address, name: `spam${i}`, issuedAt: BigInt(NOW) };
      const signature = await k.signTypedData(buildJoinRequestTypedData(request, CHAIN, GUARD) as never);
      const r = await app.inject({ method: "POST", url: "/members/join", payload: { request: { ...request, issuedAt: String(NOW) }, signature } });
      expect(r.statusCode).toBe(201);
    }
    await push.idle();
    expect(sent).toHaveLength(1);
  });
});

describe("push review: endpoint binding (no takeover)", () => {
  it("another account cannot re-point a known endpoint at itself; after the owner unsubscribes it can", async () => {
    const { app, db, push, sent } = setup();
    const hv = await login(app, customer);
    expect((await subscribe(app, hv, fcm("victim"))).statusCode).toBe(201);
    const ha = await login(app, stranger);
    // The attacker learned the victim's endpoint and tries to bind it to their own account.
    const r = await subscribe(app, ha, fcm("victim"));
    expect(r.statusCode).toBe(409);
    const row = db.prepare("SELECT account FROM push_subscriptions WHERE endpoint = ?").get(fcm("victim")) as { account: string };
    expect(row.account).toBe(customer.address.toLowerCase());
    // The victim still gets their pushes.
    push.notify(customer.address, "recovery");
    await push.idle();
    expect(sent.map((s) => s.endpoint)).toEqual([fcm("victim")]);
    // The owner re-subscribing its own endpoint (key rotation) is fine.
    expect((await subscribe(app, hv, fcm("victim"))).statusCode).toBe(201);
    // After the owner unsubscribes, the endpoint is free.
    await app.inject({ method: "DELETE", url: "/push/subscribe", headers: hv, payload: { endpoint: fcm("victim") } });
    expect((await subscribe(app, ha, fcm("victim"))).statusCode).toBe(201);
  });
});
