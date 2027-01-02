// A cash-in's hawala leaves the desk once: when confirming it fails afterwards,
// the same order goes on with the hash it has, also after a reload.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "0x00000000000000000000000000000000000000aa";
const CUSTOMER = "0x00000000000000000000000000000000000000bb";
const HASH = `0x${"a".repeat(64)}` as const;
const NEXT = `0x${"b".repeat(64)}` as const;
const wallet = { write: vi.fn() };
const chain = { waitForTransactionReceipt: vi.fn(), getTransaction: async () => ({ from: ME, nonce: 4 }) };
const order = { id: "o1", sarraf: ME, customer: CUSTOMER, direction: "on-ramp", fiat: "IRR", usdtAmount: "100000000", fiatAmount: "1000", status: "FIAT_CLAIMED", receiptId: "r" };
vi.mock("wagmi", async (orig) => ({
  ...(await orig<object>()),
  useAccount: () => ({ address: ME, isConnected: true }),
  useConfig: () => ({}),
  usePublicClient: () => chain,
  useWriteContract: () => ({ writeContractAsync: wallet.write }),
  useSignTypedData: () => ({}),
}));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));
vi.mock("@tanstack/react-query", async (orig) => ({
  ...(await orig<object>()),
  useQuery: (o: { queryKey: unknown[] }) => ({ data: o.queryKey[1] === "orders" ? { orders: [order] } : undefined }),
}));
vi.mock("./use-addresses", () => ({ useAddresses: () => ({ addresses: { reservePool: CUSTOMER }, deployed: true }) }));
vi.mock("@/components/help/help-link", () => ({ HelpLink: () => null }));
vi.mock("@/components/desk/issuance-fee", () => ({ useRedeemBps: () => 20n, useRedeemPct: () => "0.2" }));
// What is left at the desk once the hawala went out: less than the order.
vi.mock("@/components/v1d-ledger", () => ({ useSarrafState: () => ({ data: { held: wallet.write.mock.calls.length ? 0n : 100000000n } }) }));
vi.mock("@/lib/recovery/state", () => ({ useRecipientBlocked: () => false }));
import DeskOrdersPage from "@/routes/desk/desk/orders/page";
import { useIssue } from "./use-issue";

/** A freshly loaded page's issue() for an order. */
const issue = (id = "o1") => {
  let f!: ReturnType<typeof useIssue>["issue"];
  renderToString(createElement(() => ((f = useIssue(id).issue), null)));
  return f(CUSTOMER, 100000000n);
};
const page = () => renderToString(createElement(DeskOrdersPage));

beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  wallet.write.mockReset().mockResolvedValueOnce(HASH).mockResolvedValueOnce(NEXT);
  chain.waitForTransactionReceipt.mockReset().mockImplementation(async (a: { hash: string }) => ({ status: "success", transactionHash: a.hash }));
});

describe("sending a cash-in's hawala", () => {
  it("once per order: asked again, it answers with the hash it has", async () => {
    expect(await issue()).toBe(HASH);
    expect(await issue()).toBe(HASH);
    expect(wallet.write).toHaveBeenCalledTimes(1);
    expect(await issue("o2")).toBe(NEXT);
  });

  it("left while it was on its way: waits for that one", async () => {
    chain.waitForTransactionReceipt.mockImplementationOnce(() => new Promise(() => {}));
    void issue();
    await vi.waitFor(() => expect(chain.waitForTransactionReceipt).toHaveBeenCalled());
    expect(await issue()).toBe(HASH);
    expect(wallet.write).toHaveBeenCalledTimes(1);
  });

  it("one that the contract refused is not sent: it can go out again", async () => {
    chain.waitForTransactionReceipt.mockResolvedValueOnce({ status: "reverted", transactionHash: HASH });
    await expect(issue()).rejects.toThrow("txRefused");
    expect(await issue()).toBe(NEXT);
  });

  it("the order then offers only to finish, however little is left at the desk", async () => {
    expect(page()).toContain("confirmIssue");
    await issue();
    const h = page();
    expect(h).not.toContain("confirmIssue");
    expect(h).not.toContain("order-short");
    expect(h).toContain("sentFinish");
    expect(h).toMatch(/<button type="button" class="[^"]*">finishConfirm</); // not disabled
  });
});
