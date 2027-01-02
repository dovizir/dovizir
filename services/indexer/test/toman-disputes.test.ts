// Stage 5, disputes on a toman part, over HTTP against a fake escrow: who may
// see a dispute (the two sides, the judges drawn, the deal's sarraf; nobody
// else), evidence (an image's fingerprint is its keccak256, a note's is bound
// to its deal and part, each used once, only in the first 24 hours, and an
// item is its sender's alone until the escrow records it), the judge's
// written reason (only the judge whose turn it is), a split signed by one
// side and checked before the other side may use it, the history and its
// ending (a judge, the second judge, a split, a side giving way), the
// evidence file (every fingerprint checked against the escrow, a changed
// file caught), and that members never see an address.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { keccak256, toHex, verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildTomanNotReceivedTypedData, buildTomanSplitTypedData, tomanSplitDigest, toPayeeFor } from "@dovizir/sdk";
import { openDb } from "../src/db.js";
import { loadDataKey, seal } from "../src/toman-crypto.js";
import { initTomanSchema, storeNameCheck } from "../src/toman-store.js";
import { codeHashOf, initSaleSchema } from "../src/toman-sales.js";
import { initPurchaseSchema } from "../src/toman-purchases.js";
import { initOrderSchema } from "../src/toman-orders.js";
import { registerTomanDisputeRoutes, RELAYS_ALL_PER_DAY, RELAYS_PER_DAY } from "../src/toman-dispute-routes.js";
import { noteHashOf, reasonHashOf, type ChainDeal, type ChainPart, type DisputeChain, type EscrowLog } from "../src/toman-disputes.js";
import { historyOf } from "../src/toman-evidence.js";
import { extractEmbeddedFiles } from "../src/toman-evidence-pdf.js";
import { NotSent, type PartState } from "../src/toman-escrow-chain.js";

const CHAIN = 31337;
const GUARD = "0x3333333333333333333333333333333333333333";
const ESCROW = "0x7777777777777777777777777777777777777777";
const ZERO = "0x0000000000000000000000000000000000000000";
const acct = (n: number) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`);
const sarraf = acct(21);
const shop = acct(22);
const cust = acct(23);
const custSarraf = acct(24);
const judgeA = acct(25);
const judgeB = acct(26);
const stranger = acct(27);
const lo = (a: { address: string } | string) => (typeof a === "string" ? a : a.address).toLowerCase();
const ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const T0 = 1_800_000_000;
const DAY = 86_400;
const png = (tag: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d494844520000006400000050", "hex"), Buffer.from(tag)]);
const dataUrl = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;

function setup(over: Partial<Parameters<typeof registerTomanDisputeRoutes>[1]> = {}) {
  const db = openDb(":memory:");
  const key = loadDataKey({ TOMAN_DATA_KEY: "ab".repeat(32) })!;
  initTomanSchema(db);
  initSaleSchema(db);
  initPurchaseSchema(db);
  initOrderSchema(db);
  const home = new Map<string, string>([
    [lo(shop), lo(sarraf)],
    [lo(cust), lo(custSarraf)],
  ]);
  storeNameCheck(db, key, { member: lo(cust), sarraf: lo(custSarraf), name: "سارا کریمی", method: "in-person", issuedAt: T0 - 9 * DAY, signature: "0x" }, T0);
  // A flow 1 sale linked to escrow deal 7: one part, the shop pays 1,450,000 toman, the sarraf gets 5 USDT.
  db.prepare(
    `INSERT INTO toman_sales (id, customer, rep, sarraf, method, usdt, toman, rate, sarraf_toman, own_toman, to_sarraf_usdt, to_rep_usdt, account, auto, state, escrow_id, escrow_block, parts, created_at, updated_at)
     VALUES ('sale-1', ?, ?, ?, 'card', '5000000', '1450000', '290000', '1450000', '0', '5000000', '0', 'a1', 1, 'sent', '7', 10, '[{"id":0,"usdt":"5000000","toRep":false}]', ?, ?)`,
  ).run(lo(cust), lo(shop), lo(sarraf), T0, T0);
  db.prepare("INSERT INTO toman_deals (id, customer, sarraf, rep, direction, usdt, status, created_at) VALUES ('sale-1', ?, ?, ?, 'customer-sells', '5000000', 'open', ?)").run(lo(cust), lo(sarraf), lo(shop), T0);
  // The shop's receipt (as flow 1 stores it).
  const receipt = png("receipt-1");
  const codeHash = codeHashOf(key, "482913");
  db.prepare(
    "INSERT INTO toman_receipts (sale, mime, image_blob, receipt_hash, code_hash, code_label, code_blob, created_at) VALUES ('sale-1', 'image/png', ?, ?, ?, 'کد پیگیری', ?, ?)",
  ).run(seal(key, receipt.toString("base64"), "receipt|sale-1"), keccak256(toHex(receipt)), codeHash, seal(key, "482913", "code|sale-1"), T0 + 60);

  // The fake escrow: one deal, one part, and its events.
  const deal: ChainDeal = { owner: lo(cust), sarraf: lo(sarraf), customer: lo(cust), custSarraf: lo(custSarraf), customerPays: false, fromFloat: false, floatRep: ZERO, parts: 1 };
  const part: ChainPart = {
    amount: 5_000_000n,
    toPayee: 0n,
    payer: lo(shop),
    confirmer: lo(cust),
    payee: lo(sarraf),
    state: "sent",
    since: T0 + 60,
    due: T0 + 60 + 3 * DAY,
    silenceReleases: true,
    disputedAt: 0,
    reason: 0,
    drawBlock: 0n,
    judge1: ZERO,
    judge2: ZERO,
    refusedByPayer: ZERO,
    refusedByConfirmer: ZERO,
    judgeNow: ZERO,
  };
  const logs: EscrowLog[] = [];
  const used = new Set<string>([keccak256(toHex(receipt)), codeHash]);
  let block = 10;
  let t = T0;
  const emit = (name: string, args: Record<string, unknown>, tx = `0x${String(block).padStart(64, "0")}`) => logs.push({ name, args: { id: 7n, ...args }, block, logIndex: logs.length, time: t, tx });
  emit("DealOpened", { owner: lo(cust), sarraf: lo(sarraf) });
  emit("PartAdded", { partId: 0n, amount: 5_000_000n, who: lo(shop), toWho: false });
  block = 11;
  t = T0 + 60;
  emit("PartStatus", { partId: 0n, state: 1, by: lo(shop), ref: keccak256(toHex(receipt)) });
  let txFails = false;
  const states: PartState[] = ["waiting", "sent", "confirmed", "disputed", "undecided", "closed"];
  const chain: DisputeChain = {
    address: ESCROW,
    chainId: CHAIN,
    head: async () => ({ number: BigInt(block + 1), timestamp: t }),
    part: async () => {
      const start = part.disputedAt + DAY;
      const judgeNow =
        part.state !== "disputed" || t < start ? ZERO : t < start + 3 * DAY ? part.judge1 : t < start + 6 * DAY ? part.judge2 : ZERO;
      return { ...part, judgeNow };
    },
    deal: async () => ({ ...deal }),
    logs: async () => [...logs],
    disputedFrom: async (from) => ({ hits: logs.filter((l) => l.name === "Disputed" && BigInt(l.block) >= from).map(() => ({ dealId: 7n, partId: 0 })), next: BigInt(block + 1) }),
    isJudging: async (s) => [lo(judgeA), lo(judgeB)].includes(lo(s)),
    poolSize: async () => 2,
    evidenceUsed: async (h) => used.has(h.toLowerCase()),
    // The Sent transaction (block 11) carries the tracking code's hash in its input, as markSent does.
    txInput: async (h) => {
      if (txFails) throw new Error("rpc down");
      return h === `0x${"11".padStart(64, "0")}` ? (`0x1234abcd${"0".repeat(64)}${codeHash.slice(2)}` as Hex) : "0x";
    },
  };
  const app = Fastify({ bodyLimit: 12 * 1024 * 1024 });
  const r = registerTomanDisputeRoutes(app, {
    db,
    d: { chainId: CHAIN, guard: GUARD },
    key,
    reader: (req) => (req.headers["x-who"] as string | undefined) ?? null,
    homeOf: (a) => home.get(lo(a)),
    isSarraf: (a) => [lo(sarraf), lo(custSarraf), lo(judgeA), lo(judgeB)].includes(lo(a)),
    sarrafName: (a) => ({ [lo(sarraf)]: "صرافی گلستان", [lo(custSarraf)]: "صرافی آریا", [lo(judgeA)]: "صرافی پارسیان", [lo(judgeB)]: "صرافی نیک" })[lo(a)] ?? null,
    handleOf: (a) => (lo(a) === lo(shop) ? "shop1" : lo(a) === lo(cust) ? "sara" : null),
    chain,
    verifier: { verifyTypedData: (x: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(x) },
    known: (id) => id === 7n,
    syncDeal: async () => {},
    scanFrom: 0n,
    now: () => t,
    limited: () => false,
    ...over,
  });
  const as = (who: { address: string } | null, method: "GET" | "POST", url: string, body?: unknown) =>
    app.inject({ method, url, headers: { ...(who ? { "x-who": who.address } : {}), ...(body ? { "content-type": "application/json" } : {}) }, payload: body ? JSON.stringify(body) : undefined });
  /** The escrow opens a dispute (a side's call, or settle after 3 silent days without a receipt and its code, reason 0). */
  const disputeOnChain = (by: string, reason: number, hash?: string) => {
    block += 1;
    if (hash) {
      used.add(hash);
      emit("Evidence", { partId: 0n, by, hash });
    }
    part.state = "disputed";
    part.disputedAt = t;
    part.reason = reason;
    part.drawBlock = BigInt(block + 1);
    emit("PartStatus", { partId: 0n, state: 3, by, ref: `0x${"0".repeat(64)}` });
    emit("Disputed", { partId: 0n, by, reason, drawBlock: part.drawBlock });
  };
  const draw = () => {
    block += 2;
    part.drawBlock = 0n;
    part.judge1 = lo(judgeA);
    part.judge2 = lo(judgeB);
    emit("JudgesDrawn", { partId: 0n, judge1: lo(judgeA), judge2: lo(judgeB) });
  };
  const addEvidence = (by: string, hash: string) => {
    block += 1;
    used.add(hash);
    emit("Evidence", { partId: 0n, by, hash });
  };
  const close = (by: string, toPayee: bigint, judgeRef?: string) => {
    block += 1;
    const tx = `0x${"d".repeat(63)}${block % 10}`;
    if (judgeRef) emit("PartStatus", { partId: 0n, state: 3, by, ref: judgeRef }, tx);
    part.state = "closed";
    part.toPayee = toPayee;
    emit("PartStatus", { partId: 0n, state: 5, by, ref: `0x${"0".repeat(64)}` }, tx);
    emit("PartClosed", { partId: 0n, toPayee, toOwner: part.amount - toPayee }, tx);
  };
  return { db, key, app, r, as, part, deal, logs, used, chain, receipt, states, disputeOnChain, draw, addEvidence, close, warp: (s: number) => (t += s), at: () => t, failTx: (v: boolean) => (txFails = v) };
}

describe("toman disputes", () => {
  it("only the sides, the judges drawn and the deal's sarraf see a dispute; members never see an address", async () => {
    const x = setup();
    for (const w of [stranger, custSarraf, judgeA]) expect((await x.as(w, "GET", "/toman/disputes/7/0")).statusCode).toBe(404);
    expect((await x.as(null, "GET", "/toman/disputes/7/0")).statusCode).toBe(401);
    expect((await x.as(cust, "GET", "/toman/disputes/8/0")).statusCode).toBe(404);
    const v = (await x.as(cust, "GET", "/toman/disputes/7/0")).json();
    expect(v).toMatchObject({ role: "confirmer", side: "confirmer", state: "sent", flow: 1, toman: "1450000", can: { dispute: true, pdf: false } });
    expect(v.customer.name).toBe("سارا کریمی");
    expect(v.customer.checked.by).toBe("صرافی آریا");
    expect(JSON.stringify(v)).not.toMatch(ADDR);
    x.disputeOnChain(lo(cust), 1);
    x.draw();
    const j = (await x.as(judgeA, "GET", "/toman/disputes/7/0")).json();
    expect(j.role).toBe("judge");
    expect(j.desk.payer).toBe(lo(shop)); // desks see addresses
    const s = (await x.as(shop, "GET", "/toman/disputes/7/0")).json();
    expect(s).toMatchObject({ role: "payer", state: "disputed", reason: 1, openedBy: "other" });
    expect(s.judges.map((q: { name: string }) => q.name)).toEqual(["صرافی پارسیان", "صرافی نیک"]);
    // A side's app holds the refuse calls (sent, never shown), and nothing else with an address.
    expect(s.refuseCalls).toHaveLength(2);
    const { refuseCalls: _r, ...shown } = s;
    expect(JSON.stringify(shown)).not.toMatch(ADDR);
    // The list: the sides and both judges, not the customer's own sarraf.
    await x.r.syncAll();
    for (const w of [cust, shop, judgeA, judgeB, sarraf]) expect((await x.as(w, "GET", "/toman/disputes")).json().disputes).toHaveLength(1);
    expect((await x.as(custSarraf, "GET", "/toman/disputes")).json().disputes).toHaveLength(0);
    expect((await x.as(judgeB, "GET", "/toman/disputes")).json()).toMatchObject({ judging: { on: true, pool: 2 }, disputes: [{ role: "judge", judgeSlot: 2 }] });
  });

  it("an empty field of the escrow is nobody: the zero address has no role", async () => {
    const x = setup();
    const read = async () => (await x.as({ address: ZERO }, "GET", "/toman/disputes/7/0")).statusCode;
    x.disputeOnChain(lo(cust), 1);
    expect(await read()).toBe(404); // judges not drawn yet
    x.draw();
    x.part.judge2 = ZERO;
    expect(await read()).toBe(404); // one eligible sarraf: one judge
    x.part.payer = ZERO;
    x.part.state = "waiting";
    expect(await read()).toBe(404); // an order's part without a representative
  });

  it("evidence: fingerprints, one use, 24 hours, and the sender's own until the escrow records it", async () => {
    const x = setup();
    const img = png("statement-line");
    const up = await x.as(cust, "POST", "/toman/disputes/7/0/evidence", { image: dataUrl(img) });
    expect(up.statusCode).toBe(201);
    expect(up.json().hash).toBe(keccak256(toHex(img)));
    // A retry of the same file gives the same fingerprint; the other side cannot reuse it; nor the receipt.
    expect((await x.as(cust, "POST", "/toman/disputes/7/0/evidence", { image: dataUrl(img) })).json().id).toBe(up.json().id);
    expect((await x.as(shop, "POST", "/toman/disputes/7/0/evidence", { image: dataUrl(img) })).statusCode).toBe(409);
    expect((await x.as(shop, "POST", "/toman/disputes/7/0/evidence", { image: dataUrl(x.receipt) })).statusCode).toBe(409);
    expect((await x.as(cust, "POST", "/toman/disputes/7/0/evidence", { image: "data:image/png;base64,AAAA" })).statusCode).toBe(400);
    expect((await x.as(cust, "POST", "/toman/disputes/7/0/evidence", { image: dataUrl(img), text: "both" })).statusCode).toBe(400);
    // Before the escrow has it, only its sender sees it.
    const id = up.json().id;
    expect((await x.as(cust, "GET", `/toman/disputes/7/0/evidence/${id}`)).statusCode).toBe(200);
    expect((await x.as(shop, "GET", `/toman/disputes/7/0/evidence/${id}`)).statusCode).toBe(404);
    expect((await x.as(shop, "GET", "/toman/disputes/7/0")).json().evidence).toHaveLength(0);
    x.disputeOnChain(lo(cust), 1, up.json().hash);
    x.draw();
    expect((await x.as(shop, "GET", `/toman/disputes/7/0/evidence/${id}`)).statusCode).toBe(200);
    expect((await x.as(judgeB, "GET", `/toman/disputes/7/0/evidence/${id}`)).body).toBe(img.toString());
    // A note is bound to its deal and part.
    const note = await x.as(shop, "POST", "/toman/disputes/7/0/evidence", { text: "  the transfer left my account at 15:05  " });
    expect(note.json().hash).toBe(noteHashOf(7n, 0, "the transfer left my account at 15:05"));
    x.addEvidence(lo(shop), note.json().hash);
    const v = (await x.as(cust, "GET", "/toman/disputes/7/0")).json();
    expect(v.evidence.map((e: { side: string; kind: string; onChain: boolean }) => [e.side, e.kind, e.onChain])).toEqual([
      ["confirmer", "image", true],
      ["payer", "note", true],
    ]);
    expect(v.evidence[1].text).toBe("the transfer left my account at 15:05");
    // After 24 hours: no more evidence.
    x.warp(DAY + 1);
    expect((await x.as(cust, "POST", "/toman/disputes/7/0/evidence", { text: "too late now" })).statusCode).toBe(409);
    expect((await x.as(cust, "GET", "/toman/disputes/7/0")).json().can.addEvidence).toBe(false);
  });

  it("the judge whose turn it is writes the reason; its fingerprint binds the division; the first judge's turn passes to the second", async () => {
    const x = setup();
    x.disputeOnChain(lo(cust), 1);
    x.draw();
    const body = { toPayee: "2500000", text: "The statement shows half of the toman arrived." };
    // During the evidence window nobody decides.
    expect((await x.as(judgeA, "POST", "/toman/disputes/7/0/decision", body)).statusCode).toBe(409);
    x.warp(DAY + 10);
    expect((await x.as(judgeB, "POST", "/toman/disputes/7/0/decision", body)).statusCode).toBe(409);
    expect((await x.as(shop, "POST", "/toman/disputes/7/0/decision", body)).statusCode).toBe(403);
    expect((await x.as(judgeA, "POST", "/toman/disputes/7/0/decision", { ...body, text: "short" })).statusCode).toBe(400);
    expect((await x.as(judgeA, "POST", "/toman/disputes/7/0/decision", { ...body, toPayee: "5000001" })).statusCode).toBe(400);
    expect((await x.as(judgeA, "GET", "/toman/disputes/7/0")).json().can.decide).toBe(true);
    // Judge 1 stays silent: after 3 days it is judge 2's turn.
    x.warp(3 * DAY);
    expect((await x.as(judgeA, "POST", "/toman/disputes/7/0/decision", body)).statusCode).toBe(409);
    const d = await x.as(judgeB, "POST", "/toman/disputes/7/0/decision", body);
    expect(d.statusCode).toBe(201);
    expect(d.json().reasonHash).toBe(reasonHashOf(7n, 0, 2_500_000n, body.text));
    x.close(lo(judgeB), 2_500_000n, d.json().reasonHash);
    const v = (await x.as(cust, "GET", "/toman/disputes/7/0")).json();
    expect(v.result).toEqual({ toPayee: "2500000", toOwner: "2500000", by: "judge2", reason: body.text });
    // The judge who decided still reads its case.
    expect((await x.as(judgeB, "GET", "/toman/disputes/7/0")).statusCode).toBe(200);
  });

  it("a judge who decides without a reason (a zero hash) still decided: never shown as a split both sides signed", async () => {
    const x = setup();
    x.disputeOnChain(lo(cust), 1);
    x.draw();
    x.warp(DAY + 10);
    x.close(lo(judgeA), 2_000_000n, `0x${"0".repeat(64)}`);
    const v = (await x.as(cust, "GET", "/toman/disputes/7/0")).json();
    expect(v.result).toEqual({ toPayee: "2000000", toOwner: "3000000", by: "judge1", reason: null });
    expect(v.steps.map((s: { kind: string }) => s.kind)).toEqual(["opened", "sent", "disputed", "judges-drawn", "decided"]);
    expect(v.steps.at(-1)).toMatchObject({ by: "judge", slot: 1, amounts: { toPayee: "2000000", toOwner: "3000000" } });
    const pdf = await x.as(cust, "GET", "/toman/disputes/7/0/pdf");
    expect(pdf.statusCode).toBe(200);
    const records = JSON.parse(extractEmbeddedFiles(pdf.rawPayload).find((f) => f.name === "records.json")!.bytes.toString());
    expect(records.part.outcome).toBe("judge1");
    expect(records.steps.at(-1)).not.toHaveProperty("ref");
    expect(records.fingerprints.map((f: { kind: string }) => f.kind)).toEqual(["receipt"]); // no reason to check
  });

  it("while sent, both sides see what silence does and the escrow's exact time", async () => {
    const x = setup();
    const v = (await x.as(cust, "GET", "/toman/disputes/7/0")).json();
    expect(v).toMatchObject({ confirmBy: T0 + 60 + 3 * DAY, onSilence: "release", paused: false });
    // A pause moved it: the escrow's time, not one computed here.
    x.part.due += 7_200;
    x.part.silenceReleases = false;
    expect((await x.as(shop, "GET", "/toman/disputes/7/0")).json()).toMatchObject({ confirmBy: T0 + 60 + 3 * DAY + 7_200, onSilence: "dispute", usuallyAnswers: null });
    x.disputeOnChain(lo(cust), 1);
    expect((await x.as(cust, "GET", "/toman/disputes/7/0")).json()).toMatchObject({ confirmBy: null, onSilence: null });
  });

  it("released by silence: the history says so, and never that the receiver confirmed", async () => {
    const x = setup();
    x.warp(3 * DAY);
    const tx = `0x${"5".repeat(64)}`;
    const e = (name: string, args: Record<string, unknown>) => x.logs.push({ name, args: { id: 7n, partId: 0n, ...args }, block: 50, logIndex: x.logs.length, time: x.at(), tx });
    e("ReceivedBySilence", {});
    e("PartStatus", { state: 2, by: lo(stranger), ref: `0x${"0".repeat(64)}` });
    e("DealPaid", {});
    x.part.state = "closed";
    const v = (await x.as(cust, "GET", "/toman/disputes/7/0")).json();
    expect(v.steps.map((s: { kind: string }) => s.kind)).toEqual(["opened", "sent", "received-by-silence", "paid"]);
    expect(v.result).toMatchObject({ by: "paid", toPayee: "5000000" });
  });

  it("a signed \"not received\" is sent for the receiver, only theirs, only while the part is sent, once at a time", async () => {
    const sent: unknown[][] = [];
    let fail = false;
    const x = setup({
      relay: async (...a) => {
        if (fail) throw new Error("reverted");
        sent.push(a);
        x.disputeOnChain(lo(cust), a[2]);
      },
    });
    const url = "/toman/disputes/7/0/not-received";
    const sign = (who: typeof cust, reason: 1 | 2 | 3 | 4, part = 0n) => who.signTypedData(buildTomanNotReceivedTypedData(7n, part, reason, CHAIN, ESCROW));
    const good = await sign(cust, 1);
    expect((await x.as(null, "POST", url, { reason: 1, signature: good })).statusCode).toBe(401);
    // The payer, a stranger, another reason, another part, the escrow's own reason.
    expect((await x.as(shop, "POST", url, { reason: 1, signature: await sign(shop, 1) })).statusCode).toBe(404);
    expect((await x.as(stranger, "POST", url, { reason: 1, signature: await sign(stranger, 1) })).statusCode).toBe(404);
    expect((await x.as(cust, "POST", url, { reason: 2, signature: good })).statusCode).toBe(401);
    expect((await x.as(cust, "POST", url, { reason: 1, signature: await sign(cust, 1, 1n) })).statusCode).toBe(401);
    expect((await x.as(cust, "POST", url, { reason: 0, signature: good })).statusCode).toBe(400);
    expect((await x.as(cust, "POST", "/toman/disputes/8/0/not-received", { reason: 1, signature: good })).statusCode).toBe(404);
    expect(sent).toEqual([]);
    fail = true;
    expect((await x.as(cust, "POST", url, { reason: 1, signature: good })).json().code).toBe("not-sent");
    fail = false;
    expect((await x.as(cust, "POST", url, { reason: 1, signature: good })).statusCode).toBe(201);
    expect(sent).toEqual([[7n, 0, 1, good]]);
    expect((await x.as(cust, "GET", "/toman/disputes")).json().disputes).toHaveLength(1);
    // Answered: nothing is sent twice.
    expect((await x.as(cust, "POST", url, { reason: 1, signature: good })).json().code).toBe("disputed");
    // A server without the keeper's key says so.
    const y = setup();
    expect((await y.as(cust, "POST", url, { reason: 1, signature: good })).json().code).toBe("no-relay");
  });

  it("counted as received by silence but not paid out: \"not received\" still goes, with evidence; what the receiver said itself is final", async () => {
    const sent: unknown[][] = [];
    const x = setup({ relay: async (...a) => void sent.push(a) });
    const url = "/toman/disputes/7/0";
    const say = async () => x.as(cust, "POST", `${url}/not-received`, { reason: 1, signature: await cust.signTypedData(buildTomanNotReceivedTypedData(7n, 0n, 1, CHAIN, ESCROW)) });
    x.warp(3 * DAY);
    x.part.state = "confirmed"; // another part of the deal is still open
    for (const who of [cust, shop])
      expect((await x.as(who, "GET", url)).json()).toMatchObject({ state: "confirmed", counted: true, confirmBy: null, onSilence: null, can: { dispute: true } });
    expect((await x.as(shop, "POST", `${url}/evidence`, { text: "the transfer, as my bank shows it" })).statusCode).toBe(201);
    expect((await say()).statusCode).toBe(201);
    expect(sent).toHaveLength(1);
    // The receiver's own confirmation clears the flag.
    x.part.silenceReleases = false;
    expect((await x.as(cust, "GET", url)).json()).toMatchObject({ counted: false, can: { dispute: false } });
    expect((await x.as(shop, "POST", `${url}/evidence`, { text: "one more note" })).json().code).toBe("too-late");
    expect((await say()).json().code).toBe("confirmed");
    expect(sent).toHaveLength(1);
  });

  it("the sarraf may dispute what a representative sells from its hawala, not a customer's sale; all see who opened it", async () => {
    const x = setup();
    const url = "/toman/disputes/7/0";
    expect((await x.as(sarraf, "GET", url)).json()).toMatchObject({ role: "sarraf", can: { dispute: false } });
    Object.assign(x.deal, { owner: lo(sarraf), customerPays: true });
    Object.assign(x.part, { payer: lo(cust), confirmer: lo(shop), payee: lo(cust) });
    expect((await x.as(sarraf, "GET", url)).json()).toMatchObject({ role: "sarraf", side: null, can: { dispute: true, addEvidence: false, split: false, giveWay: null } });
    x.disputeOnChain(lo(sarraf), 1);
    expect((await x.as(sarraf, "GET", url)).json()).toMatchObject({ openedBy: "me", can: { dispute: false } });
    for (const who of [cust, shop]) expect((await x.as(who, "GET", url)).json().openedBy).toBe("owner");
  });

  it("the server pays for a dozen answers of one account a day, whatever becomes of them; one it did not send does not count", async () => {
    let outcome: Error = new NotSent("Toman: not signed");
    const x = setup({ relay: async () => Promise.reject(outcome) });
    const signature = await cust.signTypedData(buildTomanNotReceivedTypedData(7n, 0n, 1, CHAIN, ESCROW));
    const say = () => x.as(cust, "POST", "/toman/disputes/7/0/not-received", { reason: 1, signature });
    for (let i = 0; i <= RELAYS_PER_DAY; i++) expect((await say()).json().code).toBe("not-sent");
    outcome = new Error("disputeBySignature reverted");
    for (let i = 0; i < RELAYS_PER_DAY; i++) expect((await say()).json().code).toBe("not-sent");
    x.warp(DAY - 1);
    const r = await say();
    expect([r.statusCode, r.json().code, r.headers["retry-after"]]).toEqual([429, "relay-limit", "1"]);
    x.warp(1);
    expect((await say()).json().code).toBe("not-sent");
  });

  it("everybody together has a daily limit, and deals the server did not record have a small one of their own", async () => {
    let known = false;
    const x = setup({ relay: async () => Promise.reject(new Error("disputeBySignature reverted")), known: () => known, answers: { waitsFor: () => ({}), open: () => null, speed: () => null } as never });
    const signature = await cust.signTypedData(buildTomanNotReceivedTypedData(7n, 0n, 1, CHAIN, ESCROW));
    const say = async () => (await x.as(cust, "POST", "/toman/disputes/7/0/not-received", { reason: 1, signature })).json().code;
    // A fresh account each time: the limit per account never applies.
    const fresh = () => x.db.prepare("UPDATE toman_relays SET account = 'someone-' || id").run();
    for (let i = 0; i < RELAYS_ALL_PER_DAY.stranger; i++, fresh()) expect(await say()).toBe("not-sent");
    expect(await say()).toBe("relay-limit");
    // The same hour, a deal the server recorded: not touched by it.
    known = true;
    for (let i = 0; i < RELAYS_ALL_PER_DAY.known; i++, fresh()) expect(await say()).toBe("not-sent");
    expect(await say()).toBe("relay-limit");
    x.warp(DAY);
    expect(await say()).toBe("not-sent");
    // Dust in a deal nobody knows is never paid for.
    known = false;
    x.part.amount = 999_999n;
    expect(await say()).toBe("relay-limit");
  });

  it("a split one side signed is checked before the other side may use it; the escrow's digest matches", async () => {
    const x = setup();
    x.disputeOnChain(lo(cust), 0); // after 3 days, by itself (no receipt with its code)
    x.draw();
    const toPayee = toPayeeFor(5_000_000n, 1_450_000n, 725_000n);
    expect(toPayee).toBe(2_500_000n);
    const typed = buildTomanSplitTypedData(7n, 0n, toPayee, CHAIN, ESCROW);
    const sig = await shop.signTypedData(typed);
    expect(tomanSplitDigest(7n, 0n, toPayee, CHAIN, ESCROW)).toMatch(/^0x[0-9a-f]{64}$/);
    // Someone else's signature, or a different amount: refused.
    expect((await x.as(shop, "POST", "/toman/disputes/7/0/split", { toPayee: "2500000", signature: await cust.signTypedData(typed) })).statusCode).toBe(401);
    expect((await x.as(shop, "POST", "/toman/disputes/7/0/split", { toPayee: "2500001", signature: sig })).statusCode).toBe(401);
    expect((await x.as(judgeA, "POST", "/toman/disputes/7/0/split", { toPayee: "2500000", signature: sig })).statusCode).toBe(403);
    const ok = await x.as(shop, "POST", "/toman/disputes/7/0/split", { toPayee: "2500000", signature: sig });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().offers).toEqual({ mine: { toPayee: "2500000" }, theirs: null });
    const c = (await x.as(cust, "GET", "/toman/disputes/7/0")).json();
    expect(c.openedBy).toBe("auto");
    expect(c.offers.theirs).toEqual({ toPayee: "2500000", signature: sig });
    // Both judges silent: Undecided; the split still closes it.
    x.warp(7 * DAY + 1);
    x.part.state = "undecided";
    x.close(lo(cust), 2_500_000n);
    expect((await x.as(cust, "GET", "/toman/disputes/7/0")).json().result).toMatchObject({ by: "split", toPayee: "2500000" });
  });

  it("history: giving way on either side, and a paid part", async () => {
    const x = setup();
    x.disputeOnChain(lo(shop), 4);
    x.close(lo(shop), 0n); // the representative gives way: back to the customer
    const names = () => null;
    expect(historyOf(x.logs, 0, x.deal, x.part, names).result).toMatchObject({ by: "payer-gave-way", toPayee: 0n, toOwner: 5_000_000n });
    const y = setup();
    y.disputeOnChain(lo(cust), 2);
    y.logs.push({ name: "PartStatus", args: { id: 7n, partId: 0n, state: 2, by: lo(cust), ref: `0x${"0".repeat(64)}` }, block: 99, logIndex: 99, time: y.at(), tx: "0xa" });
    y.logs.push({ name: "DealPaid", args: { id: 7n }, block: 99, logIndex: 100, time: y.at(), tx: "0xa" });
    y.part.state = "closed";
    const h = historyOf(y.logs, 0, y.deal, y.part, names);
    expect(h.result).toMatchObject({ by: "confirmer-gave-way", toPayee: 5_000_000n });
    expect(h.steps.map((s) => s.kind)).toEqual(["opened", "sent", "disputed", "confirmed", "paid"]);
  });

  it("the evidence file checks every fingerprint against the escrow and catches a changed file", async () => {
    const x = setup();
    expect((await x.as(cust, "GET", "/toman/disputes/7/0/pdf")).statusCode).toBe(409); // not before a dispute
    const img = png("evidence-for-pdf");
    const up = (await x.as(cust, "POST", "/toman/disputes/7/0/evidence", { image: dataUrl(img) })).json();
    x.disputeOnChain(lo(cust), 1, up.hash);
    x.draw();
    const r = await x.as(shop, "GET", "/toman/disputes/7/0/pdf");
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("application/pdf");
    const pdf = r.rawPayload;
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    const files = extractEmbeddedFiles(pdf);
    const records = JSON.parse(files.find((f) => f.name === "records.json")!.bytes.toString("utf8"));
    expect(records.escrow).toEqual({ address: ESCROW, chainId: CHAIN, dealId: "7", partId: 0, parts: 1 });
    expect(records.part).toMatchObject({ state: "disputed", usdt: "5000000", reason: 1, judges: [{ slot: 1, name: "صرافی پارسیان" }, { slot: 2, name: "صرافی نیک" }] });
    expect(records.fingerprints).toEqual([
      { kind: "receipt", hash: keccak256(toHex(x.receipt)), check: "ok", block: 11 },
      { kind: "evidence", hash: up.hash, check: "ok", block: 12 },
    ]);
    expect(records.codes).toEqual([{ label: "کد پیگیری", check: "ok" }]);
    for (const f of files.filter((q) => q.name !== "records.json")) expect(records.fingerprints.map((p: { hash: string }) => p.hash)).toContain(keccak256(toHex(f.bytes)));
    // No wallet in the records: the only address is the escrow's.
    expect([...JSON.stringify(records).matchAll(new RegExp(ADDR.source, "g"))].map((m) => m[0])).toEqual([ESCROW]);
    // A stored file changed after upload is shown as changed.
    const row = x.db.prepare("SELECT id FROM toman_evidence").get() as { id: string };
    x.db.prepare("UPDATE toman_evidence SET blob = ? WHERE id = ?").run(seal(x.key, png("tampered").toString("base64"), `evidence|${row.id}`), row.id);
    const again = JSON.parse(extractEmbeddedFiles((await x.as(cust, "GET", "/toman/disputes/7/0/pdf")).rawPayload).find((f) => f.name === "records.json")!.bytes.toString());
    expect(again.fingerprints[1]).toMatchObject({ kind: "evidence", check: "changed" });
    // Strangers and the customer's own sarraf get nothing.
    expect((await x.as(custSarraf, "GET", "/toman/disputes/7/0/pdf")).statusCode).toBe(404);
  });
  it("a receipt or a code another deal recorded is not this part's: never \"ok\"; a chain error fails the file", async () => {
    const x = setup();
    x.disputeOnChain(lo(cust), 1);
    x.draw();
    const recs = async () => JSON.parse(extractEmbeddedFiles((await x.as(cust, "GET", "/toman/disputes/7/0/pdf")).rawPayload).find((f) => f.name === "records.json")!.bytes.toString());
    expect((await recs()).codes).toEqual([{ label: "کد پیگیری", check: "ok" }]);
    // Swap the stored receipt for another deal's (its hash IS in the escrow's usedEvidence, just not this part's).
    const other = png("another-deals-receipt");
    x.used.add(keccak256(toHex(other)));
    x.db.prepare("UPDATE toman_receipts SET image_blob = ?, receipt_hash = ? WHERE sale = 'sale-1'").run(seal(x.key, other.toString("base64"), "receipt|sale-1"), keccak256(toHex(other)));
    const r = await recs();
    expect(r.fingerprints.find((f: { kind: string }) => f.kind === "receipt")).toMatchObject({ hash: keccak256(toHex(other)), check: "not-on-chain" });
    // A code the escrow knows from elsewhere, not in this part's Sent transaction.
    const code2 = codeHashOf(x.key, "777777");
    x.used.add(code2);
    x.db.prepare("UPDATE toman_receipts SET code_hash = ?, code_blob = ? WHERE sale = 'sale-1'").run(code2, seal(x.key, "777777", "code|sale-1"));
    expect((await recs()).codes).toEqual([{ label: "کد پیگیری", check: "not-on-chain" }]);
    // An RPC failure is an error, never a "not on chain" in a court-facing file.
    x.failTx(true);
    expect((await x.as(cust, "GET", "/toman/disputes/7/0/pdf")).statusCode).toBe(503);
  });
  it("a dispute the scan could not record (an RPC error) is retried, not skipped by the cursor", async () => {
    const x = setup();
    x.disputeOnChain(lo(cust), 1);
    const part = x.chain.part;
    x.chain.part = async () => {
      throw new Error("rpc down");
    };
    await x.r.syncAll();
    expect((await x.as(judgeA, "GET", "/toman/disputes")).json().disputes).toHaveLength(0);
    x.chain.part = part;
    x.draw();
    await x.r.syncAll();
    const list = (await x.as(judgeA, "GET", "/toman/disputes")).json().disputes;
    expect(list).toMatchObject([{ dealId: "7", partId: 0, role: "judge", state: "disputed", toman: "1450000" }]);
  });
  it("a picture whose pixels do not decode does not keep the places of the evidence file", async () => {
    const x = setup();
    // 10×10 with an alpha channel; its IDAT is not zlib data (the checksums are not read).
    const broken = Buffer.from(`89504e470d0a1a0a0000000d494844520000000a0000000a0806000000000000000000000849444154${"00".repeat(12)}0000000049454e4400000000`, "hex");
    const up = await x.as(cust, "POST", "/toman/disputes/7/0/evidence", { image: dataUrl(broken) });
    expect(up.statusCode).toBe(201);
    x.disputeOnChain(lo(cust), 1, up.json().hash);
    const both = await Promise.all([1, 2].map(() => x.as(cust, "GET", "/toman/disputes/7/0/pdf")));
    expect(both.map((q) => q.statusCode)).toEqual([200, 200]);
    expect((await x.as(shop, "GET", "/toman/disputes/7/0/pdf")).statusCode).toBe(200);
  });
  it("the evidence file is rate limited; without the escrow's history no partial view is shown", async () => {
    const x = setup();
    x.disputeOnChain(lo(cust), 1);
    x.draw();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await x.as(cust, "GET", "/toman/disputes/7/0/pdf")).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    expect((await x.as(shop, "GET", "/toman/disputes/7/0/pdf")).statusCode).toBe(200); // per person
    const logs = x.chain.logs;
    x.chain.logs = async () => {
      throw new Error("range too large");
    };
    expect((await x.as(shop, "GET", "/toman/disputes/7/0")).statusCode).toBe(503);
    x.chain.logs = logs;
    expect((await x.as(shop, "GET", "/toman/disputes/7/0")).statusCode).toBe(200);
  });
});
