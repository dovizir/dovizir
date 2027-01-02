// Hawala that moves in two steps: the transfer, then its report to the server.
// When the report fails, the button must only report, never send again.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "0x00000000000000000000000000000000000000aa";
const ESCROW = "0x00000000000000000000000000000000000000e5";
const HASH = `0x${"1".repeat(64)}`;
const NEXT = `0x${"2".repeat(64)}`;
const { wallet, server, page } = vi.hoisted(() => ({
  wallet: { write: vi.fn(), wait: vi.fn() },
  server: { fetch: vi.fn() },
  page: { state: [] as unknown[], at: 0 }, // what useState holds from one render to the next
}));
vi.mock("react", async (orig) => ({
  ...(await orig<object>()),
  useState: (first: unknown) => {
    const n = page.at++;
    if (!(n in page.state)) page.state[n] = typeof first === "function" ? first() : first;
    return [page.state[n], (v: unknown) => void (page.state[n] = typeof v === "function" ? v(page.state[n]) : v)];
  },
}));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));
vi.mock("@tanstack/react-query", async (orig) => ({ ...(await orig<object>()), useQueryClient: () => ({ invalidateQueries: async () => undefined }) }));
vi.mock("wagmi", async (orig) => ({
  ...(await orig<object>()),
  useAccount: () => ({ address: ME, isConnected: true }),
  usePublicClient: () => ({ waitForTransactionReceipt: wallet.wait, getTransaction: async () => ({ from: ME, nonce: 1 }) }),
  useWriteContract: () => ({ writeContractAsync: wallet.write }),
}));
vi.mock("@/lib/hooks", () => ({
  useAddresses: () => ({ addresses: { iouToken: ESCROW }, v1: {}, deployed: true }),
  useIouBalance: () => ({ byTranche: [{ sarraf: ME, id: 1n, balance: 1_000_000_000n }] }),
}));
import { sponsorMessage } from "@/lib/embedded/sponsor-message";
import type { SaleView } from "@/lib/toman/api";
import { CustomerSale } from "./customer-sale";
import { BuyWithHawala } from "./rep-settle";
import { FinishReport } from "./ui";

const sale = {
  id: "s1", role: "customer", state: "accepted", method: "card", usdt: "5000000", toman: "1450000", rate: "290000", fromOwnToman: "0", toSarrafUsdt: "5000000", toRepUsdt: "0",
  createdAt: 1, answerBy: null, fundBy: null, representative: { handle: "shop", kind: "shop" }, sarraf: { name: "S" }, escrow: null, fund: { escrow: ESCROW, usdt: "5000000", data: "0x" },
} as unknown as SaleView;
const quote = { quote: "q1", amount: "29100000", usdt: "100000000", rate: "291000", sarraf: { name: "S" }, payTo: `0x${"0".repeat(63)}1` };

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
/** Renders the component and returns what carries this test id. */
function find(C: () => ReactNode, testId: string): Record<string, any> | undefined {
  let found: Record<string, unknown> | undefined;
  const look = (x: ReactNode): void => {
    if (Array.isArray(x)) return x.forEach(look);
    if (!isValidElement(x)) return;
    const el = x as El;
    if (el.props["data-testid"] === testId) found = el.props;
    if (el.type === FinishReport) look(FinishReport(el.props as never));
    look(el.props.children);
  };
  page.at = 0;
  renderToString(createElement(() => (look(C()), null)));
  return found;
}
async function tap(C: () => ReactNode, testId: string) {
  const b = find(C, testId);
  if (!b || b.disabled) throw new Error(`${testId}: ${b ? "disabled" : "not there"}`);
  await b.onClick();
}
const reload = () => void (page.state = []);
const Sale = () => CustomerSale({ sale });
const Buy = () => BuyWithHawala({ me: ME });
const answer = (status: number, body: object) => ({ ok: status < 400, status, json: async () => body });
const reports = () => server.fetch.mock.calls.filter(([, o]) => String(o?.body).includes("txHash")).map(([, o]) => JSON.parse(o.body));

beforeEach(() => {
  reload();
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  vi.stubGlobal("fetch", server.fetch);
  wallet.write.mockReset().mockResolvedValueOnce(HASH).mockResolvedValueOnce(NEXT);
  wallet.wait.mockReset().mockImplementation(async ({ hash }: { hash: string }) => ({ status: "success", transactionHash: hash }));
  server.fetch.mockReset().mockResolvedValue(answer(200, {}));
});

describe("a toman sale whose hawala was sent, but not reported", () => {
  it("offers only to finish the report, also after a reload, and reports the same transaction", async () => {
    server.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(answer(503, {}));
    await tap(Sale, "sell-confirm");
    expect(find(Sale, "sell-confirm")!.disabled).toBe(true);
    reload();
    expect(find(Sale, "sell-confirm")!.disabled).toBe(true);
    await tap(Sale, "finish-report-go");
    await tap(Sale, "finish-report-go");
    expect(wallet.write).toHaveBeenCalledTimes(1);
    expect(reports()).toEqual([{ txHash: HASH }, { txHash: HASH }, { txHash: HASH }]);
    expect(find(Sale, "finish-report-go")).toBeUndefined();
  });

  it("nobody knows how it ended: it is not offered again", async () => {
    wallet.write.mockReset().mockRejectedValue(Object.assign(new Error("An unknown RPC error occurred."), { details: sponsorMessage("unconfirmed") }));
    await tap(Sale, "sell-confirm");
    expect(find(Sale, "sell-confirm")!.disabled).toBe(true);
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("one the chain refused moved nothing: it can be sent again", async () => {
    wallet.wait.mockResolvedValueOnce({ status: "reverted", transactionHash: HASH });
    await tap(Sale, "sell-confirm");
    await tap(Sale, "sell-confirm");
    expect(wallet.write).toHaveBeenCalledTimes(2);
    expect(reports()).toEqual([{ txHash: NEXT }]);
  });
});

describe("a representative's hawala for its toman", () => {
  const toQuote = async () => {
    find(Buy, "settle-hawala-amount")!.onChange({ target: { value: "29100000" } });
    server.fetch.mockResolvedValueOnce(answer(200, quote));
    await tap(Buy, "settle-hawala-quote");
  };

  it("sent, and the report lost: the next tap reports it under the same quote, also after a reload", async () => {
    await toQuote();
    server.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await tap(Buy, "settle-hawala-pay");
    expect(find(Buy, "settle-hawala-pay")).toBeUndefined();
    reload();
    expect(find(Buy, "settle-hawala-quote")).toBeUndefined();
    await tap(Buy, "finish-report-go");
    expect(wallet.write).toHaveBeenCalledTimes(1);
    expect(reports()).toEqual([{ txHash: HASH, quote: "q1" }, { txHash: HASH, quote: "q1" }]);
    expect(find(Buy, "settle-hawala-quote")).toBeDefined();
  });

  it("the server had it, and only its answer was lost: done", async () => {
    await toQuote();
    server.fetch.mockResolvedValueOnce(answer(409, { code: "recorded", reported: true }));
    await tap(Buy, "settle-hawala-pay");
    expect(find(Buy, "finish-report-go")).toBeUndefined();
    expect(page.state).not.toContain("recorded");
  });

  it("refused for good: said so, and another payment needs another quote", async () => {
    await toQuote();
    server.fetch.mockResolvedValueOnce(answer(409, { code: "quote-ended" }));
    await tap(Buy, "settle-hawala-pay");
    expect(page.state).toContain("quote-ended");
    expect(find(Buy, "settle-hawala-pay")).toBeUndefined();
    expect(wallet.write).toHaveBeenCalledTimes(1);
  });
});
