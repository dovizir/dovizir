/**
 * Remote cash-in/out names how the fiat leg moves: card-to-card or bank
 * transfer. The field is optional and additive — orders (and databases) from
 * before it existed keep working.
 */
import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { getOrder, initRampSchema, insertOrder, type OrderRecord } from "../src/ramp-store.js";

const base: Omit<OrderRecord, "receiptId" | "issueTx" | "redeemTx"> = {
  id: "o-1",
  quoteId: "q-1",
  sarraf: "0xsarraf",
  customer: "0xcustomer",
  direction: "off-ramp",
  fiat: "IRR",
  usdtAmount: "1000000",
  fiatAmount: "600000",
  status: "QUOTED",
  customerBank: "6037 9900 0000 0000",
  createdAt: 1,
  updatedAt: 1,
};

function fresh() {
  const d = openDb(":memory:");
  initRampSchema(d);
  return d;
}

describe("ramp order pay method", () => {
  it("stores and returns the chosen method", () => {
    const d = fresh();
    insertOrder(d, { ...base, payMethod: "card" });
    expect(getOrder(d, "o-1")?.payMethod).toBe("card");
  });

  it("is optional: an order without it reads back undefined", () => {
    const d = fresh();
    insertOrder(d, base);
    expect(getOrder(d, "o-1")?.payMethod).toBeUndefined();
  });

  it("migrates a database created before the column existed, idempotently", () => {
    const d = fresh();
    d.exec("ALTER TABLE ramp_orders DROP COLUMN pay_method");
    initRampSchema(d); // a later boot adds it back
    initRampSchema(d); // and a third is a no-op
    insertOrder(d, { ...base, payMethod: "transfer" });
    expect(getOrder(d, "o-1")?.payMethod).toBe("transfer");
  });
});
