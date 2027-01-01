import { describe, expect, it, vi } from "vitest";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, decodeFunctionData, encodeFunctionData, type Address } from "viem";
import { MAINTAINER_DECISION_KINDS, SHOP_STATUS, shopEscrowAbi, type MaintainerDecision } from "@dovizir/sdk";
import { registryAbi } from "@/lib/v1d/abi";
import { actionsFor, planAction, withReasonHash, type ActionName } from "./actions";
import { DECISIONS, decision, NOW, SARRAF, SHOP } from "./decisions.fixture";

const a = (c: string) => `0x${c.repeat(40)}` as Address;
const M = a("a");
const B = a("b");
const C = { sarrafRegistry: a("1"), shopEscrow: a("5"), costTreasury: a("6"), protocolGuard: a("7") };
const DAY = 86_400;

/** A chain that answers by function name; a missing answer is a test mistake. */
function chain(answers: Record<string, unknown>, sim: () => unknown = () => ({})) {
  const all: Record<string, unknown> = { maintainer: M, businessApprover: B, businessApprovedAt: 0n, approvalEndsAt: 0n, pausedUntil: 0n, ...answers };
  return {
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      if (!(functionName in all)) throw new Error(`no answer for ${functionName}`);
      return all[functionName];
    }),
    getBlock: async () => ({ timestamp: BigInt(NOW) }),
    simulateContract: vi.fn(async () => sim()),
  };
}
const order = (status: string, amount = 320_000_000n) => ({
  buyer: a("c"), shop: SHOP, sarraf: SARRAF, status: SHOP_STATUS.indexOf(status as never), since: 0n, shipDays: 1, trancheId: 1n, amount, toBuyer: 120_000_000n,
});
const claim = (x: object = {}) => ({ filedAt: BigInt(NOW - 8 * DAY), withdrawn: false, amount: 1_500_000_000n, paid: 0n, ...x });

const pick = (d: MaintainerDecision, name: ActionName) => actionsFor(d).find((x) => x.name === name)!;
const plan = (pc: ReturnType<typeof chain>, who: Address, d: MaintainerDecision, name: ActionName, input = {}) =>
  planAction(pc as never, C, who, d, pick(d, name), { given: { about: 1, readVersion: async () => 1, record: async () => 1 }, ...input });
const byKind = (kind: string) => DECISIONS.find((d) => d.kind === kind)!;

describe("the buttons of each kind", () => {
  it("are fixed by the kind, never by what the server sends", () => {
    const names = Object.fromEntries(MAINTAINER_DECISION_KINDS.map((k) => [k, actionsFor(byKind(k)).map((x) => x.name)]));
    expect(names).toEqual({
      "business-check": ["approveBusiness"],
      "business-recheck": ["approveBusiness", "withdrawBusiness"],
      "order-appeal": ["refundBuyer", "payShop", "splitOrder"],
      "cost-claim": ["payCosts", "withdrawCost"],
      "gas-low": [],
      suspicious: ["pause"],
      health: [],
    });
    expect(actionsFor(DECISIONS.find((d) => d.facts.state === "voted-down")!)).toEqual([]);
  });
  it("ignores calldata or addresses slipped into a decision", async () => {
    const d = { ...byKind("business-check"), to: a("9"), data: "0xdead", facts: { address: a("9"), to: a("9") } } as never;
    const p = await plan(chain({}), B, d, "approveBusiness");
    expect(p).toMatchObject({ ok: true, request: { address: C.sarrafRegistry, functionName: "approveBusiness", args: [SARRAF] } });
  });
  it("refuses an id that is about something else, and an action of another kind", async () => {
    const d = byKind("business-check");
    expect(await plan(chain({}), B, { ...d, subject: a("9") }, "approveBusiness")).toEqual({ ok: false, why: "badDecision", until: undefined });
    expect(await planAction(chain({}) as never, C, M, d, pick(byKind("suspicious"), "pause"))).toMatchObject({ ok: false, why: "badDecision" });
  });
});

describe("business approval", () => {
  const d = byKind("business-check");
  const re = byKind("business-recheck");
  it("is the approver's, by the chain", async () => {
    expect(await plan(chain({}), M, d, "approveBusiness")).toMatchObject({ ok: false, why: "notYou" });
  });
  it("says whether it approves, renews or cancels a withdrawal", async () => {
    const old = BigInt(NOW - 370 * DAY);
    const say = async (x: Record<string, unknown>, dd = d) => { const p = await plan(chain(x), B, dd, "approveBusiness"); return p.ok ? p.say : p.why; };
    expect(await say({})).toBe("approve");
    expect(await say({ businessApprovedAt: BigInt(NOW - DAY) })).toBe("settled");
    expect(await say({ businessApprovedAt: old }, re)).toBe("renew");
    expect(await say({ businessApprovedAt: old, approvalEndsAt: BigInt(NOW + DAY) }, re)).toBe("keep");
    expect(await say({ businessApprovedAt: old, approvalEndsAt: BigInt(NOW - DAY) })).toBe("approve"); // it ended: a new one
  });
  it("renews within the year if the details changed after the approval, and not once that was looked at", async () => {
    const changed = DECISIONS.find((x) => x.facts.changedAt)!;
    const at = (t: number) => plan(chain({ businessApprovedAt: BigInt(t) }), B, changed, "approveBusiness");
    expect(await at(NOW - 40 * DAY)).toMatchObject({ ok: true, say: "renew", request: { functionName: "approveBusiness", args: [changed.subject] } });
    expect(await at(Number(changed.facts.changedAt))).toMatchObject({ ok: true }); // the same second: the server keeps it open
    expect(await at(Number(changed.facts.changedAt) + 1)).toMatchObject({ ok: false, why: "settled" });
    // The approval came after the change, but was for earlier details: the recheck names it, so it can be given again.
    const after = Number(changed.facts.changedAt) + 1;
    const again = { ...changed, facts: { ...changed.facts, approvedAt: String(after) } };
    expect(await plan(chain({ businessApprovedAt: BigInt(after) }), B, again, "approveBusiness")).toMatchObject({ ok: true, say: "renew" });
    expect(await plan(chain({ businessApprovedAt: BigInt(after + 1) }), B, again, "approveBusiness")).toMatchObject({ ok: false, why: "settled" });
  });
  it("is not signed for details other than the ones on the screen, and not without reading them", async () => {
    const at = (given: unknown) => plan(chain({}), B, d, "approveBusiness", { given });
    expect(await at({ about: 2, readVersion: async () => 2 })).toMatchObject({ ok: true });
    expect(await at({ about: 2, readVersion: async () => 3 })).toMatchObject({ ok: false, why: "detailsChanged" });
    expect(await at({ about: 0, readVersion: async () => 0 })).toMatchObject({ ok: true }); // none were given, and that is what was shown
    // On the signature the server notes what was on the screen; before it, nothing is noted.
    const record = vi.fn(async () => 2), look = vi.fn(async () => 2);
    const given = { about: 2, readVersion: look, record };
    expect(await plan(chain({}), B, d, "approveBusiness", { given })).toMatchObject({ ok: true });
    expect([look.mock.calls.length, record.mock.calls.length]).toEqual([1, 0]);
    expect(await plan(chain({}), B, d, "approveBusiness", { given, signing: true })).toMatchObject({ ok: true });
    expect([look.mock.calls.length, record.mock.calls.length]).toEqual([1, 1]);
    record.mockResolvedValueOnce(3);
    expect(await plan(chain({}), B, d, "approveBusiness", { given, signing: true })).toMatchObject({ ok: false, why: "detailsChanged" });
    record.mockRejectedValueOnce(new Error("offline"));
    expect(await plan(chain({}), B, d, "approveBusiness", { given, signing: true })).toMatchObject({ ok: false, why: "detailsUnread" });
    const readVersion = vi.fn(async () => 1);
    for (const g of [undefined, { about: null, readVersion }, { about: 1, readVersion: async () => { throw new Error("offline"); } }])
      expect(await at(g)).toMatchObject({ ok: false, why: "detailsUnread" });
    expect(readVersion).not.toHaveBeenCalled();
  });
  it("reads the details after everything else, so that the least time is left for a change", async () => {
    const order: string[] = [];
    const pc = chain({}, () => { order.push("chain"); return {}; });
    await plan(pc, B, d, "approveBusiness", { given: { about: 1, readVersion: async () => { order.push("details"); return 1; } } });
    expect(order).toEqual(["chain", "details"]);
  });
  it("withdraws with the public reason and tells the day it ends", async () => {
    const on = { businessApprovedAt: BigInt(NOW - 370 * DAY) };
    expect(await plan(chain(on), B, re, "withdrawBusiness", { reason: "  " })).toMatchObject({ ok: false, why: "needReason" });
    const p = await plan(chain(on), B, re, "withdrawBusiness", { reason: " closed shop " });
    expect(p).toMatchObject({ ok: true, say: "withdraw", dates: { date: NOW + 7 * DAY } });
    if (!p.ok) return;
    const { functionName, args } = decodeFunctionData({ abi: registryAbi, data: encodeFunctionData(p.request as never) });
    expect([functionName, args]).toEqual(["withdrawBusinessApproval", [SARRAF, "closed shop"]]);
    expect(await plan(chain({ ...on, approvalEndsAt: 5n }), B, re, "withdrawBusiness", { reason: "x" })).toMatchObject({ ok: false, why: "settled" });
  });
});

describe("a shop order", () => {
  const d = byKind("order-appeal");
  const r = { reason: "the parcel never came" };
  it("takes the amount from the chain, not from the server", async () => {
    const pc = chain({ orderOf: order("appealed", 500_000_000n) });
    expect(await plan(pc, M, d, "refundBuyer", r)).toMatchObject({ ok: true, values: { amount: "500" }, request: { functionName: "decide", args: [41n, 500_000_000n, expect.any(String)] } });
    expect(await plan(pc, M, d, "payShop", r)).toMatchObject({ ok: true, request: { args: [41n, 0n, expect.any(String)] } });
  });
  it("divides only strictly inside the amount", async () => {
    const pc = chain({ orderOf: order("disputed") });
    expect(await plan(pc, M, d, "splitOrder", { ...r, part: "100.5" })).toMatchObject({ ok: true, say: "split", values: { toBuyer: "100.5", toShop: "219.5", amount: "320" } });
    for (const part of ["0", "320", "321", "-1", "abc", ""]) expect(await plan(pc, M, d, "splitOrder", { ...r, part }), part).toMatchObject({ ok: false, why: "badPart" });
  });
  it("refuses a settled order, another shop's order and a stranger", async () => {
    expect(await plan(chain({ orderOf: order("closed") }), M, d, "refundBuyer", r)).toMatchObject({ why: "settled" });
    expect(await plan(chain({ orderOf: { ...order("appealed"), shop: a("9") } }), M, d, "payShop", r)).toMatchObject({ why: "badDecision" });
    expect(await plan(chain({ orderOf: order("appealed") }), B, d, "payShop", r)).toMatchObject({ why: "notYou" });
    expect(await plan(chain({ orderOf: order("appealed") }), M, decision("order-appeal", SHOP, "4x"), "payShop", r)).toMatchObject({ why: "badDecision" });
  });
  it("needs a reason, whose hash goes into the call and nothing else changes", async () => {
    const pc = chain({ orderOf: order("appealed") });
    expect(await plan(pc, M, d, "payShop")).toMatchObject({ why: "needReason" });
    const p = await plan(pc, M, d, "refundBuyer", r);
    if (!p.ok) throw new Error(p.why);
    const hash = `0x${"ab".repeat(32)}` as const;
    const sent = decodeFunctionData({ abi: shopEscrowAbi, data: encodeFunctionData(withReasonHash(p.request, hash) as never) });
    expect(sent).toEqual({ functionName: "decide", args: [41n, 320_000_000n, hash] });
  });
});

describe("a running cost", () => {
  const d = byKind("cost-claim");
  const base = { claimCount: 9n, isRejected: false, claimsDue: 2_000_000_000n, funds: 5_000_000_000n, claimAt: claim() };
  it("says what payClaims really pays: every accepted cost, as far as the fund goes", async () => {
    expect(await plan(chain(base), M, d, "payCosts")).toMatchObject({ ok: true, say: "payCosts", values: { total: "2,000", due: "2,000", to: M }, request: { functionName: "payClaims", args: [] } });
    expect(await plan(chain({ ...base, funds: 700_000_000n }), M, d, "payCosts")).toMatchObject({ say: "payCostsPart", values: { total: "700", due: "2,000" } });
  });
  it("waits, or has nothing to do", async () => {
    const why = async (x: object, name: ActionName = "payCosts") => { const p = await plan(chain({ ...base, ...x }), M, d, name); return p.ok ? p.say : p.why; };
    expect(await why({ claimAt: claim({ filedAt: BigInt(NOW - DAY) }) })).toBe("notYet");
    expect(await why({ isRejected: true })).toBe("settled");
    expect(await why({ claimAt: claim({ paid: 1_500_000_000n }) })).toBe("settled");
    expect(await why({ claimAt: claim({ withdrawn: true }) }, "withdrawCost")).toBe("settled");
    expect(await why({ funds: 0n })).toBe("noFunds");
    expect(await why({ claimCount: 3n })).toBe("badDecision");
  });
  it("numbers a cost as the public list does", async () => {
    expect(await plan(chain(base), M, d, "withdrawCost")).toMatchObject({ say: "withdrawCost", values: { id: "4" }, request: { functionName: "withdrawClaim", args: [3n] } });
  });
});

describe("the pause", () => {
  const d = byKind("suspicious");
  it("ends in 72 hours at the latest, and waits 7 days after the last one", async () => {
    expect(await plan(chain({}), M, d, "pause")).toMatchObject({ ok: true, dates: { date: NOW + 3 * DAY } });
    expect(await plan(chain({ pausedUntil: BigInt(NOW + 5) }), M, d, "pause")).toMatchObject({ why: "alreadyPaused", until: NOW + 5 });
    expect(await plan(chain({ pausedUntil: BigInt(NOW - DAY) }), M, d, "pause")).toMatchObject({ why: "cooldown", until: NOW + 6 * DAY });
    expect(await plan(chain({ pausedUntil: BigInt(NOW - 7 * DAY) }), M, d, "pause")).toMatchObject({ ok: true });
  });
});

describe("before the signature", () => {
  const d = byKind("order-appeal");
  const r = { reason: "x" };
  it("a second reading that differs has another basis, one that does not has the same", async () => {
    const basis = async (o: object) => { const p = await plan(chain({ orderOf: o }), M, d, "refundBuyer", r); return p.ok && p.basis; };
    expect(await basis(order("appealed"))).toBe(await basis(order("appealed")));
    expect(await basis(order("appealed"))).not.toBe(await basis(order("appealed", 1n)));
  });
  it("a call the chain would refuse is not offered; a dead connection is not mistaken for that", async () => {
    const revert = () => {
      const cause = new ContractFunctionRevertedError({ abi: shopEscrowAbi, functionName: "decide", message: "Shop: not the judge" });
      throw new ContractFunctionExecutionError(cause, { abi: shopEscrowAbi, functionName: "decide", args: [41n, 0n, `0x${"0".repeat(64)}`], contractAddress: C.shopEscrow });
    };
    expect(await plan(chain({ orderOf: order("disputed") }, revert), M, d, "payShop", r)).toMatchObject({ ok: false, why: "refused" });
    await expect(plan(chain({ orderOf: order("disputed") }, () => { throw new Error("fetch failed"); }), M, d, "payShop", r)).rejects.toThrow("fetch failed");
  });
});
