// What every screen says about something sent before the page was opened.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStore, ME, network } from "@/lib/embedded/fake-network";
import { keepOp, pendingOps } from "@/lib/embedded/pending";
import { rememberedSent } from "@/lib/v1d/sent";
import { askEarlier } from "./earlier-send";

const HASH = `0x${"a".repeat(64)}` as const;
const op = { hash: HASH, nonce: 4n, validUntil: 1_900_000_300n, block: 1_000n, at: Date.now(), what: HASH, action: "dovizir.sent.x", note: "q1", fee: 1n, tip: 1n };
let w: ReturnType<typeof network>;
const carriedOut = (hash: `0x${string}`, success = true) => {
  w.nonce = 5n;
  w.ran.push({ hash, nonce: 4n, fee: 1n, tip: 1n, callData: "0x", end: null, success, block: 1_000n, tx: HASH });
};
beforeEach(() => { w = network(); browserStore(); keepOp(ME, op); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("nothing was sent: nothing is said", async () => {
  browserStore();
  expect(await askEarlier(ME)).toBeNull();
});
it("on its way, then done: its page finds the transaction, and it is forgotten here", async () => {
  expect(await askEarlier(ME)).toBe("waiting");
  carriedOut(HASH);
  expect(await askEarlier(ME)).toBe("done");
  expect(rememberedSent("dovizir.sent.x")).toMatchObject({ hash: HASH, note: "q1" });
  expect(pendingOps(ME)).toEqual([]);
});
it.each([
  ["its end time passed", () => w.later(301n)],
  ["another one took its place", () => carriedOut(`0x${"b".repeat(64)}`)],
  ["it was undone", () => carriedOut(HASH, false)],
])("it did not go through: %s", async (_, happens) => {
  happens();
  expect(await askEarlier(ME)).toBe("ended");
  expect(pendingOps(ME)).toEqual([]);
});
it("nobody can say: that is said, and it stays remembered", async () => {
  carriedOut(HASH);
  w.forgetful = true;
  expect(await askEarlier(ME)).toBe("unknown");
  expect(pendingOps(ME)).toHaveLength(1);
});
it("no network: still on its way, for all we know", async () => {
  w.deaf = true;
  expect(await askEarlier(ME)).toBe("waiting");
});
