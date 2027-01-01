import { describe, expect, it } from "vitest";
import { foldSealed as fold } from "../src/sealed-activity.js";
import { holderActivity, sarrafActivity } from "../src/activity.js";
import { memberView } from "../src/store.js";
import type { IndexedEvent } from "../src/types.js";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const SEALED = a(0x5ea1), S = a(1), PAYER = a(2), PAYEE = a(3), ID = BigInt(S).toString();
const ZERO = a(0);
let log = 0;
const e = (contract: IndexedEvent["contract"], event: string, block: number, args: Record<string, string>): IndexedEvent =>
  ({ contract, event, args, blockNumber: block, blockTime: 1000 + block, logIndex: log++, txHash: `0x${block}` });
const move = (b: number, from: string, to: string, value: string) => e("iouToken", "TransferSingle", b, { operator: from, from, to, id: ID, value });
const paid = (b: number, seal: string, amount: string) =>
  [move(b, PAYER, SEALED, amount), e("sealedPay", "Paid", b, { payer: PAYER, seal, id: ID, amount, refundAt: "9" })];
const delivered = (b: number, seal: string, amount: string) =>
  [move(b, SEALED, PAYEE, amount), e("sealedPay", "Delivered", b, { payer: PAYER, seal, to: PAYEE })];
const returned = (b: number, seal: string, amount: string) =>
  [e("sealedPay", "Returned", b, { payer: PAYER, seal }), move(b, SEALED, PAYER, amount)];
/** All seals but 0xdd are this server's. */
const foldSealed = (events: IndexedEvent[]) => fold(events, (seal) => seal !== "0xdd");
const start = () => move(1, ZERO, PAYER, "100");

describe("a sealed payment in a history", () => {
  it("delivered: one transfer between the two people", () => {
    const f = foldSealed([start(), ...paid(2, "0xaa", "30"), ...delivered(3, "0xaa", "30")]);
    expect(holderActivity(f.events, PAYER)).toMatchObject([
      { direction: "out", counterparty: PAYEE, amount: "30", txHash: "0x3" },
      { direction: "in", counterparty: ZERO },
    ]);
    expect(holderActivity(f.events, PAYEE)).toMatchObject([{ direction: "in", counterparty: PAYER, amount: "30" }]);
    // Told apart from a transfer made straight to an account.
    expect(holderActivity(f.events, PAYER).map((t) => !!t.sealed)).toEqual([true, false]);
    expect(memberView(f.events, PAYEE).history.map((t) => !!t.sealed)).toEqual([true]);
    expect(sarrafActivity(f.events, S).history.some((t) => t.sealed)).toBe(false); // none of its own
  });

  it("a seal made elsewhere: one transfer too, and not a payment to a name", () => {
    const f = foldSealed([start(), ...paid(2, "0xdd", "30"), ...delivered(3, "0xdd", "30")]);
    const [row] = holderActivity(f.events, PAYER);
    expect(row).toMatchObject({ direction: "out", counterparty: PAYEE, amount: "30" });
    expect(row!.sealed).toBeUndefined();
  });

  it("returned: nothing happened; waiting: still shown, to the contract", () => {
    const back = foldSealed([start(), ...paid(2, "0xaa", "30"), ...returned(3, "0xaa", "30")]);
    expect(holderActivity(back.events, PAYER)).toHaveLength(1);
    const wait = foldSealed([start(), ...paid(2, "0xaa", "30")]);
    expect(holderActivity(wait.events, PAYER)[0]).toMatchObject({ direction: "out", counterparty: SEALED });
    expect(wait.contracts.has(SEALED)).toBe(true);
  });

  it("several in one transaction, and a recipient that moves hawala while being paid", () => {
    const d = delivered(3, "0xaa", "30");
    const f = foldSealed([
      start(), ...paid(2, "0xaa", "30"), ...paid(2, "0xbb", "20"), ...paid(2, "0xcc", "20"),
      d[0]!, move(3, PAYEE, a(9), "1"), { ...d[1]!, logIndex: log++ }, ...returned(3, "0xbb", "20"), ...delivered(3, "0xcc", "20"),
    ]);
    expect(holderActivity(f.events, PAYER).filter((t) => t.direction === "out").map((t) => [t.counterparty, t.amount])).toEqual([[PAYEE, "30"], [PAYEE, "20"]]);
    expect(f.events.some((x) => x.event === "TransferSingle" && [x.args.from, x.args.to].includes(SEALED))).toBe(false);
  });

  it("balances never use the folded story: waiting money is not the payer's", () => {
    const raw = [start(), ...paid(2, "0xaa", "30")];
    const f = foldSealed(raw);
    expect(memberView(raw, PAYER, f.events).totalBalance).toBe("70");
    expect(sarrafActivity(raw, S, 200, f.events).circulation).toEqual([
      { holder: PAYER, balance: "70", member: false },
      { holder: SEALED, balance: "30", member: false },
    ]);
  });
});
