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
    expect(await get(A)).toEqual({ module: M, known: true, ever: true, completeTo: "87" });
    expect(await get(B)).toEqual({ module: M, known: true, ever: false, completeTo: "87" });
    expect((await app.inject({ url: "/recovery/history/nope" })).statusCode).toBe(400);
  });
});
