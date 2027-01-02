// One on-chain hand-out settles one paid cash-in order, however often the
// re-scan reads its event and whoever gets there first, the sync or the desk.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildRampActionTypedData } from "@dovizir/sdk";
import type { IndexerConfig } from "../src/config.js";
import { openDb, setLastBlock } from "../src/db.js";
import { registerRampRoutes } from "../src/ramp-routes.js";
import { getOrder, initRampSchema, insertOrder, insertReceipt, updateOrder } from "../src/ramp-store.js";
import { buildSources, syncOnce } from "../src/sync.js";

const Z = "0x0000000000000000000000000000000000000000" as const;
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const CHAIN = 31337;
const GUARD = a(0x33);
const NOW = 1_800_000_000;
const TX = "0x" + "ab".repeat(32);
const AMOUNT = 100_000_000n;
const customer = a(0xc1);
const sarraf = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const cfg: IndexerConfig = {
  rpcUrl: "",
  chainId: CHAIN,
  addresses: {
    iouToken: a(1), reservePool: a(2), insuranceFund: a(3), sarrafRegistry: a(4), memberRegistry: a(5),
    noteVault: Z, purchaseInsurance: Z, escrow: Z, usdt: a(6),
    recoveryModule: Z, costTreasury: Z, shopEscrow: Z, sealedPay: Z, protocolGuard: Z, paymaster: Z, entryPoint: Z,
  },
  protocolGuard: Z,
  tomanEscrow: Z,
  startBlock: 100n,
  pageSize: 10_000n,
  reorgDepth: 12n,
  pollIntervalMs: 0,
  dbPath: ":memory:",
  port: 0,
  bundlerExecutor: Z,
  bundlerUtility: Z,
};

/** `logs` hand-outs of the same amount, all in transaction TX at block 501, mined at NOW. */
function setup(logs = 1) {
  const db = openDb(":memory:");
  initRampSchema(db);
  setLastBlock(db, 500n);
  const app = Fastify();
  registerRampRoutes(app, {
    db, chainId: CHAIN, guard: GUARD, now: () => NOW, isCertified: () => true,
    chain: { verifyTypedData: (x: never) => verifyTypedData(x) } as never,
  });
  const issued = Array.from({ length: logs }, (_, logIndex) => ({
    eventName: "Issued", args: { sarraf: sarraf.address, to: customer, amount: AMOUNT }, blockNumber: 501n, logIndex, transactionHash: TX,
  }));
  const poll = (head: bigint) =>
    syncOnce({
      db, cfg, sources: buildSources(cfg),
      client: {
        getBlockNumber: async () => head,
        getBlock: async () => ({ timestamp: BigInt(NOW) }),
        getLogs: async (q: { address: string; fromBlock: bigint; toBlock: bigint }) =>
          q.address === a(2) && q.fromBlock <= 501n && q.toBlock >= 501n ? issued : [],
      } as never,
    });
  /** An order of AMOUNT whose receipt was uploaded at `paidAt`. */
  const paid = (id: string, paidAt: number) => {
    insertOrder(db, {
      id, quoteId: `q-${id}`, sarraf: sarraf.address, customer, direction: "on-ramp", fiat: "IRR",
      usdtAmount: AMOUNT.toString(), fiatAmount: "1", status: "QUOTED", createdAt: NOW - 600, updatedAt: NOW - 600,
    });
    const r = insertReceipt(db, { orderId: id, uploader: customer, mime: "image/png", hash: "0x", blob: Buffer.from("x") }, paidAt);
    updateOrder(db, id, { status: "FIAT_CLAIMED", receiptId: r.id }, paidAt);
  };
  const confirm = async (id: string) => {
    const msg = { party: sarraf.address, orderId: id, action: "confirm" as const, payload: TX, expiresAt: BigInt(NOW + 300) };
    const signature = await sarraf.signTypedData(buildRampActionTypedData(msg, CHAIN, GUARD) as never);
    return app.inject({
      method: "POST", url: `/orders/${id}/confirm`,
      payload: { txHash: TX, auth: { party: sarraf.address, expiresAt: NOW + 300, signature } },
    });
  };
  const status = (...ids: string[]) => ids.map((id) => getOrder(db, id)!.status);
  return { db, poll, paid, confirm, status };
}

describe("one hand-out settles one cash-in order", () => {
  it("the re-scan of the same event leaves the second paid order open", async () => {
    const { poll, paid, status } = setup();
    paid("one", NOW - 60);
    paid("two", NOW - 50);
    await poll(501n);
    await poll(503n);
    expect(status("one", "two")).toEqual(["SETTLED", "FIAT_CLAIMED"]);
  });

  it("the desk confirms first: the event does not move on to the other order", async () => {
    const { poll, paid, confirm, status } = setup();
    paid("one", NOW - 60);
    paid("two", NOW - 50);
    expect((await confirm("one")).statusCode).toBe(200);
    await poll(501n);
    expect(status("one", "two")).toEqual(["SETTLED", "FIAT_CLAIMED"]);
  });

  it("the sync guessed the older order, the desk names the newer one: the hand-out moves there", async () => {
    const { db, poll, paid, confirm, status } = setup();
    paid("one", NOW - 60);
    paid("two", NOW - 50);
    await poll(501n);
    expect((await confirm("two")).json().order.status).toBe("SETTLED");
    await poll(503n);
    expect(status("one", "two")).toEqual(["FIAT_CLAIMED", "SETTLED"]);
    expect(getOrder(db, "one")!.issueTx).toBeUndefined();
  });

  it("an order paid after the hand-out is not settled by it", async () => {
    const { poll, paid, status } = setup();
    await poll(501n);
    paid("late", NOW + 5);
    await poll(503n);
    expect(status("late")).toEqual(["FIAT_CLAIMED"]);
  });

  it("two hand-outs in one transaction settle two orders, not three", async () => {
    const { poll, paid, status } = setup(2);
    for (const id of ["one", "two", "three"]) paid(id, NOW - 60);
    await poll(501n);
    await poll(503n);
    expect(status("one", "two", "three").filter((s) => s === "SETTLED")).toHaveLength(2);
  });
});
