import { describe, expect, it } from "vitest";
import { courierActivity } from "../src/courier.js";
import type { IndexedEvent } from "../src/types.js";
import { courierRelayAbi } from "@dovizir/sdk";

const PAYER = "0x00000000000000000000000000000000000000a1";
const PAYEE = "0x00000000000000000000000000000000000000b2";
const OTHER = "0x00000000000000000000000000000000000000c3";
let n = 1;
const ev = (event: string, args: Record<string, string>): IndexedEvent => {
  const i = n++;
  return { contract: "courierRelay", event, blockNumber: i, blockTime: i * 10, logIndex: 0, txHash: `0x${i.toString(16).padStart(64, "0")}`, args };
};

describe("courierActivity", () => {
  const events = [
    ev("CourierTransfer", { from: PAYER, to: PAYEE, nonce: "0x01", id: "7", amount: "120000000", relayer: PAYEE }),
    ev("CourierTransfer", { from: OTHER, to: PAYER, nonce: "0x02", id: "7", amount: "5000000", relayer: OTHER }),
    ev("AuthorizationCanceled", { from: PAYER, nonce: "0x03" }),
    ev("AuthorizationCanceled", { from: OTHER, nonce: "0x04" }),
  ];

  it("lists a payer's settled and cancelled notes, newest first", () => {
    const rows = courierActivity(events, PAYER);
    expect(rows.map((r) => [r.kind, r.direction, r.nonce])).toEqual([
      ["canceled", "out", "0x03"],
      ["settled", "in", "0x02"],
      ["settled", "out", "0x01"],
    ]);
    expect(rows[2]).toMatchObject({ counterparty: PAYEE, amount: "120000000", relayer: PAYEE });
  });

  it("a payee sees only what paid it", () => {
    expect(courierActivity(events, PAYEE)).toEqual([
      expect.objectContaining({ kind: "settled", direction: "in", counterparty: PAYER, nonce: "0x01" }),
    ]);
  });

  it("the SDK ABI carries both events the indexer decodes", () => {
    const names = courierRelayAbi.filter((x) => x.type === "event").map((x) => (x as { name: string }).name);
    expect(names).toEqual(expect.arrayContaining(["CourierTransfer", "AuthorizationCanceled"]));
  });
});
