// A representative says it sent a transfer back. That is only its word: the
// customer keeps "I paid" with the receipt, and the representative must answer it.
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const ME = "0x00000000000000000000000000000000000000aa";
const { list } = vi.hoisted(() => ({ list: { purchases: [] as unknown[] } }));
vi.mock("wagmi", async (orig) => ({
  ...(await orig<object>()),
  useAccount: () => ({ address: ME, isConnected: true }),
  useConfig: () => ({}),
  usePublicClient: () => ({}),
  useWriteContract: () => ({ writeContractAsync: vi.fn() }),
  useSignTypedData: () => ({ signTypedDataAsync: vi.fn() }),
}));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));
vi.mock("@tanstack/react-query", async (orig) => ({
  ...(await orig<object>()),
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
  useQuery: () => ({ data: list }),
}));
import { CustomerPurchase } from "./customer-purchase";
import { RepPurchases } from "./rep-purchases";

const NOW = Math.floor(Date.now() / 1000);
const purchase = (o: object) =>
  ({
    id: "p1", role: "customer", state: "held", way: "transfer", transferBy: "card", usdt: "10000000", toman: "2920000", rate: "292000", createdAt: NOW,
    answerBy: null, payBy: NOW + 600, paidAt: null, doneAt: null, sarraf: { name: "B", handle: null }, representative: { handle: "corner-shop", kind: "shop" },
    account: { bank: "melli", kind: "personal" }, receipts: [], sentBack: { at: NOW, hasImage: true, codeLabel: "کد پیگیری", code: "123" },
    escrow: { dealId: "7", part: "waiting" }, silence: null, ...o,
  }) as never;
const ids = (x: ReactNode) => [...renderToString(createElement(MemoryRouter, null, x)).matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]);

describe("a recorded return", () => {
  it("leaves the customer both answers: I paid with the receipt, or let the hawala go", () => {
    const h = ids(createElement(CustomerPurchase, { p: purchase({}) }));
    expect(h).toContain("purchase-receipt-file");
    expect(h).toContain("purchase-paid");
    expect(h.filter((x) => x === "purchase-give-back")).toHaveLength(1);
  });

  it("marked paid all the same: the representative gets both answers", () => {
    list.purchases = [purchase({ role: "representative", state: "sent", escrow: { dealId: "7", part: "sent" } })];
    const h = ids(createElement(RepPurchases));
    expect(h).toContain("rep-received");
    expect(h).toContain("not-received");
    expect(h).not.toContain("rep-other-name");
  });

  it("not marked paid: nothing is asked of the representative", () => {
    list.purchases = [purchase({ role: "representative" })];
    expect(ids(createElement(RepPurchases))).not.toContain("rep-receive");
  });
});
