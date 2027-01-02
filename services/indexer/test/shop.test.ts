/** Online shopping: orders from events, and who may read them and their texts. */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { shopNoteHash } from "@dovizir/sdk";
import { openDb, upsertEvents } from "../src/db.js";
import { claimHandle, initDirectorySchema } from "../src/directory.js";
import { registerShopRoutes } from "../src/shop.js";
import type { IndexedEvent } from "../src/types.js";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const BUYER = a(1), SHOP = a(2), SARRAF = a(3), MAINTAINER = a(4), STRANGER = a(5), OTHER_SHOP = a(6);
const SALT = `0x${"ab".repeat(16)}`;
const Z = `0x${"0".repeat(64)}`;

let n = 0;
const ev = (event: string, args: Record<string, string>, blockTime = 1000 + n): IndexedEvent => ({
  contract: "shopEscrow",
  event,
  blockNumber: ++n,
  blockTime,
  logIndex: 0,
  txHash: `0x${n.toString(16).padStart(64, "0")}`,
  args,
});

async function setup() {
  const db = openDb(":memory:");
  initDirectorySchema(db);
  claimHandle(db, BUYER, "maryam", 1);
  claimHandle(db, SHOP, "bakery", 1);
  const app = Fastify();
  let who: string | null = null;
  registerShopRoutes(app, { db, reader: () => who, maintainer: async () => MAINTAINER, now: () => 5000 });
  const as = (x: string | null) => (who = x);
  const note = async (author: string, text: string) => {
    as(author);
    const res = await app.inject({ method: "POST", url: "/shop/notes", payload: { salt: SALT, text } });
    expect(res.statusCode).toBe(200);
    expect(res.json().hash).toBe(shopNoteHash(SALT as `0x${string}`, text));
    return res.json().hash as string;
  };
  const me = async (x: string) => {
    as(x);
    return (await app.inject({ method: "GET", url: "/shop/me" })).json();
  };
  return { db, app, as, note, me };
}

const paid = (details: string, id = "1") =>
  ev("OrderPaid", { id, buyer: BUYER, shop: SHOP, sarraf: SARRAF, trancheId: "7", amount: "100", shipDays: "3", detailsHash: details });
const status = (code: number, by: string, ref = Z, toBuyer = "0", id = "1") =>
  ev("OrderStatus", { id, status: String(code), by, toBuyer, ref });

describe("shop routes", () => {
  it("need a session", async () => {
    const { app } = await setup();
    expect((await app.inject({ method: "GET", url: "/shop/me" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/shop/notes", payload: { salt: SALT, text: "x" } })).statusCode).toBe(401);
  });

  it("show an order only to its buyer, shop, sarraf, and the maintainer once disputed", async () => {
    const { db, note, me } = await setup();
    const details = await note(BUYER, "two loaves, 12 Palm Street");
    upsertEvents(db, [paid(details), ev("ShopSet", { shop: SHOP, sarraf: SARRAF, enabled: "true" })]);

    for (const [who, role] of [[BUYER, "buyer"], [SHOP, "shop"], [SARRAF, "sarraf"]] as const) {
      const [order] = (await me(who)).orders;
      expect(order.role).toBe(role);
      expect(order.details).toBe("two loaves, 12 Palm Street");
      expect([order.buyerHandle, order.shopHandle]).toEqual(["maryam", "bakery"]);
      // Names, never addresses or transaction hashes.
      expect(JSON.stringify(order)).not.toMatch(/0x[0-9a-f]{40}/i);
    }
    expect((await me(STRANGER)).orders).toEqual([]);
    expect((await me(MAINTAINER)).orders).toEqual([]);
    upsertEvents(db, [status(7, BUYER)]);
    expect((await me(MAINTAINER)).orders[0].role).toBe("maintainer");
    expect((await me(SARRAF)).shops).toEqual([{ handle: "bakery", address: SHOP, shipDays: 7 }]);
  });

  it("never shows a text written by someone outside the order", async () => {
    const { db, note, me } = await setup();
    const forged = await note(STRANGER, "not the buyer's words");
    upsertEvents(db, [paid(forged)]);
    expect((await me(BUYER)).orders[0].details).toBeNull();
  });

  it("never shows a text whose hash was copied from another order", async () => {
    const { db, note, me } = await setup();
    const details = await note(BUYER, "insulin, 12 Palm Street");
    const track = await note(SHOP, "tracking 998877");
    const ruling = await note(SARRAF, "the box was broken");
    const other = { buyer: STRANGER, shop: SHOP, sarraf: SARRAF, trancheId: "7", amount: "1", shipDays: "3" };
    upsertEvents(db, [
      paid(details),
      status(3, SHOP, track),
      status(8, SARRAF, ruling),
      // A buyer pays the same shop with the hashes of its and its sarraf's texts.
      ev("OrderPaid", { id: "2", ...other, detailsHash: track }),
      ev("OrderPaid", { id: "3", ...other, detailsHash: ruling }),
      // Another shop ships to the same buyer with the hash of that buyer's order.
      ev("OrderPaid", { id: "4", ...other, buyer: BUYER, shop: OTHER_SHOP, detailsHash: Z }),
      status(3, OTHER_SHOP, details, "0", "4"),
    ]);
    const texts = async (who: string) =>
      (await me(who)).orders.map((o: { details: string | null; steps: { text: string | null }[] }) => [o.details, ...o.steps.map((s) => s.text)]);
    expect(await texts(STRANGER)).toEqual([[null, null], [null, null]]);
    expect(await texts(OTHER_SHOP)).toEqual([[null, null, null]]);
    // The order the texts were written for still shows them.
    expect((await texts(SHOP)).at(-1)).toEqual(["insulin, 12 Palm Street", "insulin, 12 Palm Street", "tracking 998877", "the box was broken"]);
  });

  it("follows the order; added evidence does not restart the clock; claims net out", async () => {
    const { db, note, me } = await setup();
    const why = await note(SHOP, "sent with the courier");
    const owed = (event: string, amount: string) => ev(event, { account: BUYER, trancheId: "7", amount });
    upsertEvents(db, [
      paid(Z),
      status(2, SHOP),
      status(3, SHOP, why),
      status(5, BUYER, Z),
      status(5, BUYER, why),
      ev("OrderClosed", { id: "1", toBuyer: "30", toShop: "70" }),
      owed("Owed", "30"),
    ]);
    let body = await me(BUYER);
    const o = body.orders[0];
    expect(o.status).toBe("closed");
    expect(o.toBuyer).toBe("30");
    expect(o.steps.map((s: { status: string }) => s.status)).toEqual(["paid", "accepted", "shipped", "problem", "problem", "closed"]);
    expect(o.steps[2]).toMatchObject({ by: "shop", text: "sent with the courier" });
    expect(body.owed).toEqual([{ trancheId: "7", amount: "30" }]);
    upsertEvents(db, [owed("Claimed", "30")]);
    body = await me(BUYER);
    expect(body.owed).toEqual([]);
  });

  it("limits the size of a text", async () => {
    const { app, as } = await setup();
    as(BUYER);
    const res = await app.inject({ method: "POST", url: "/shop/notes", payload: { salt: SALT, text: "x".repeat(2001) } });
    expect(res.statusCode).toBe(400);
  });
});
