/**
 * Online shopping escrow (ShopEscrow.sol): orders folded from its events, and
 * the texts behind the hashes on chain (what was bought, the delivery address,
 * tracking, evidence, rulings).
 *
 *   GET  /shop/me        my orders (as buyer, shop, sarraf, maintainer),
 *                        my shops (sarraf), my shop setting, what I can claim
 *   POST /shop/notes     keep a text whose hash will go on chain
 *
 * Who reads what: an order and its texts, only its buyer, its shop, its sarraf
 * and the maintainer. The buyer and the shop see each other by @handle: no
 * address and no transaction hash. A text is shown on a step only when its
 * author is the one who put its hash on chain: hashes are public, and anyone
 * can copy one into an order of their own.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SHOP_STATUS, shopNoteHash, type ShopStatus } from "@dovizir/sdk";
import { allEvents, type DB } from "./db.js";
import { handleOfAccount } from "./directory.js";
import { tokenBucket } from "./rate-limit.js";
import type { IndexedEvent } from "./types.js";

export interface ShopStep {
  status: ShopStatus;
  at: number;
  /** Who moved it: null when anyone did (a timeout). */
  by: "buyer" | "shop" | "sarraf" | "maintainer" | null;
  toBuyer: string;
  ref: string;
}

export interface ShopOrder {
  id: number;
  buyer: string;
  shop: string;
  sarraf: string;
  trancheId: string;
  amount: string;
  shipDays: number;
  detailsHash: string;
  status: ShopStatus;
  since: number;
  toBuyer: string;
  steps: ShopStep[];
}

export interface ShopRecord {
  shop: string;
  sarraf: string;
  enabled: boolean;
  shipDays: number;
}

const ZERO_REF = `0x${"0".repeat(64)}`;

export function deriveShop(events: IndexedEvent[], maintainer: string | null) {
  const orders = new Map<number, ShopOrder>();
  const shops = new Map<string, ShopRecord>();
  const owed = new Map<string, bigint>(); // account:tranche
  const shopOf = (shop: string) => {
    let s = shops.get(shop);
    if (!s) shops.set(shop, (s = { shop, sarraf: "", enabled: false, shipDays: 7 }));
    return s;
  };
  for (const e of events) {
    if (e.contract !== "shopEscrow") continue;
    const a = e.args;
    const id = Number(a.id);
    if (e.event === "ShopSet") Object.assign(shopOf(a.shop!), { sarraf: a.sarraf!, enabled: a.enabled === "true" });
    else if (e.event === "ShipDaysSet") shopOf(a.shop!).shipDays = Number(a.shipDays);
    else if (e.event === "OrderPaid") {
      orders.set(id, {
        id,
        buyer: a.buyer!,
        shop: a.shop!,
        sarraf: a.sarraf!,
        trancheId: a.trancheId!,
        amount: a.amount!,
        shipDays: Number(a.shipDays),
        detailsHash: a.detailsHash!,
        status: "paid",
        since: e.blockTime,
        toBuyer: "0",
        steps: [{ status: "paid", at: e.blockTime, by: "buyer", toBuyer: "0", ref: a.detailsHash! }],
      });
    } else if (e.event === "OrderStatus" || e.event === "OrderClosed") {
      const o = orders.get(id);
      if (!o) continue;
      if (e.event === "OrderClosed") {
        o.status = "closed";
        o.since = e.blockTime;
        o.toBuyer = a.toBuyer!;
        o.steps.push({ status: "closed", at: e.blockTime, by: null, toBuyer: a.toBuyer!, ref: ZERO_REF });
        continue;
      }
      const status = SHOP_STATUS[Number(a.status)] ?? "none";
      const who = a.by!;
      const by =
        who === o.buyer ? "buyer" : who === o.shop ? "shop" : who === maintainer ? "maintainer" : who === o.sarraf ? "sarraf" : null;
      // Added evidence repeats the status: it must not restart the clock.
      if (status !== o.status) {
        o.status = status;
        o.since = e.blockTime;
        o.toBuyer = a.toBuyer!;
      }
      o.steps.push({ status, at: e.blockTime, by, toBuyer: a.toBuyer!, ref: a.ref! });
    } else if (e.event === "Owed" || e.event === "Claimed") {
      const key = `${a.account}:${a.trancheId}`;
      const sign = e.event === "Owed" ? 1n : -1n;
      owed.set(key, (owed.get(key) ?? 0n) + sign * BigInt(a.amount!));
    }
  }
  return { orders, shops, owed };
}

export interface ShopDeps {
  db: DB;
  /** The read-session holder (ramp-routes' reader), or null. */
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  maintainer: () => Promise<string | null>;
  now?: () => number;
  /** Still certified: a sarraf that is not cannot judge, so the maintainer does. */
  canJudge?: (sarraf: string) => boolean;
  /** The head block's time: the contract's deadlines are judged on it. */
  chainNow?: () => Promise<number>;
}

export const SHOP_NOTE_MAX = 2000;

const noteBody = z
  .object({ salt: z.string().regex(/^0x[0-9a-f]{32}$/), text: z.string().min(1).max(SHOP_NOTE_MAX) })
  .strict();

export function registerShopRoutes(app: FastifyInstance, deps: ShopDeps): void {
  const { db } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  db.exec(`CREATE TABLE IF NOT EXISTS shop_notes (
    hash TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (hash, author)
  )`);
  const writes = tokenBucket({ burst: 30, perSecond: 0.1, now });
  const unauth = { error: "sign in first", code: "session" };

  app.post("/shop/notes", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    if (!writes(who).ok) return reply.code(429).send({ error: "too many requests, retry later" });
    const b = noteBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad request" });
    const hash = shopNoteHash(b.data.salt, b.data.text);
    db.prepare(`INSERT OR IGNORE INTO shop_notes (hash, author, body, created_at) VALUES (?, ?, ?, ?)`).run(
      hash,
      who,
      b.data.text,
      now(),
    );
    return { hash };
  });

  app.get("/shop/me", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send(unauth);
    let maintainer: string | null = null;
    try {
      maintainer = (await deps.maintainer())?.toLowerCase() ?? null;
    } catch {
      /* unknown: no maintainer view */
    }
    const { orders, shops, owed } = deriveShop(allEvents(db), maintainer);
    const isMaintainer = who === maintainer;
    const note = db.prepare(`SELECT body FROM shop_notes WHERE hash = ? AND author = ?`);

    const view = (o: ShopOrder) => {
      const text = (ref: string, by: ShopStep["by"]) => {
        const author = by === "maintainer" ? maintainer : by && o[by];
        if (ref === ZERO_REF || !author) return null;
        return (note.get(ref, author) as { body: string } | undefined)?.body ?? null;
      };
      const { buyer, shop, sarraf, detailsHash, steps, ...rest } = o;
      return {
        ...rest,
        role: who === buyer ? "buyer" : who === shop ? "shop" : who === sarraf ? "sarraf" : "maintainer",
        sarrafCanJudge: sarraf !== buyer && sarraf !== shop && (deps.canJudge?.(sarraf) ?? true),
        buyerHandle: handleOfAccount(db, buyer),
        shopHandle: handleOfAccount(db, shop),
        details: text(detailsHash, "buyer"),
        steps: steps.map((s) => ({ status: s.status, at: s.at, by: s.by, toBuyer: s.toBuyer, text: text(s.ref, s.by) })),
      };
    };

    const mine = [...orders.values()].filter(
      (o) =>
        o.buyer === who ||
        o.shop === who ||
        o.sarraf === who ||
        // The maintainer judges appeals, and disputes a sarraf did not.
        (isMaintainer && o.steps.some((s) => s.status === "disputed")),
    );
    const own = shops.get(who);
    let chainNow = now();
    try {
      chainNow = (await deps.chainNow?.()) ?? chainNow;
    } catch {
      /* our clock is close enough to show buttons; the contract decides */
    }
    return {
      now: chainNow,
      orders: mine.sort((a, b) => b.id - a.id).map(view),
      shop: own?.enabled ? { shipDays: own.shipDays } : null,
      shops: [...shops.values()]
        .filter((s) => s.enabled && s.sarraf === who)
        .map((s) => ({ handle: handleOfAccount(db, s.shop), address: s.shop, shipDays: s.shipDays })),
      owed: [...owed.entries()]
        .filter(([k, v]) => v > 0n && k.startsWith(`${who}:`))
        .map(([k, v]) => ({ trancheId: k.slice(k.indexOf(":") + 1), amount: v.toString() })),
    };
  });
}
