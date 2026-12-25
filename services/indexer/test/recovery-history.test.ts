import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { openDb, upsertEvents } from "../src/db.js";
import { registerRecoveryHistory } from "../src/recovery-history.js";

const M = "0x00000000000000000000000000000000000000cc";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";

describe("GET /recovery/history/:addr", () => {
  it("knows who ever set or cleared a recoverer, and when it cannot know", async () => {
    const db = openDb(":memory:");
    const app = Fastify();
    registerRecoveryHistory(app, { db, module: M, startBlock: 1n, reorgDepth: 12n });
    const get = async (a: string) => (await app.inject({ url: `/recovery/history/${a}` })).json();

    expect(await get(A)).toMatchObject({ known: false, ever: false });

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('sources', ?)").run(JSON.stringify([`recoveryModule:${M}`]));
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('lastBlock', '100')").run();
    upsertEvents(db, [{
      contract: "recoveryModule", event: "RecovererSet", blockNumber: 50, logIndex: 0, txHash: "0x01",
      blockTime: 1, args: { account: A, sarraf: "0x0000000000000000000000000000000000000000" },
    }]);
    expect(await get(A)).toEqual({ module: M, known: true, ever: true, clearedByLeave: null, completeTo: "87" });
    expect(await get(B)).toEqual({ module: M, known: true, ever: false, clearedByLeave: null, completeTo: "87" });
    expect((await app.inject({ url: "/recovery/history/nope" })).statusCode).toBe(400);
  });

  it("tells a recoverer cleared by leaving from one the member turned off", async () => {
    const db = openDb(":memory:");
    const app = Fastify();
    registerRecoveryHistory(app, { db, module: M, startBlock: 1n, reorgDepth: 12n });
    const cleared = async () => (await app.inject({ url: `/recovery/history/${A}` })).json().clearedByLeave;
    const ZERO = "0x0000000000000000000000000000000000000000";
    const ev = (contract: "recoveryModule" | "memberRegistry", event: string, blockNumber: number, txHash: string, args: Record<string, string>, logIndex = 0) =>
      upsertEvents(db, [{ contract, event, blockNumber, logIndex, txHash, blockTime: 1, args }]);

    ev("recoveryModule", "RecovererSet", 10, "0x01", { account: A, sarraf: B });
    expect(await cleared()).toBeNull(); // on
    ev("recoveryModule", "RecovererSet", 20, "0x02", { account: A, sarraf: ZERO });
    ev("memberRegistry", "MemberLeft", 20, "0x02", { member: A, sarraf: B }, 1);
    expect(await cleared()).toBe("0x02"); // cleared by leaving
    ev("recoveryModule", "RecovererSet", 30, "0x03", { account: A, sarraf: B });
    expect(await cleared()).toBeNull(); // on again
    ev("recoveryModule", "RecovererSet", 40, "0x04", { account: A, sarraf: ZERO });
    expect(await cleared()).toBeNull(); // the member's own opt-out
    ev("memberRegistry", "MemberLeft", 50, "0x05", { member: A, sarraf: B }); // leaving afterwards changes nothing
    expect(await cleared()).toBeNull();
  });
});
