// A cash-out is paid in two steps: the transfer, then its report to the server.
// When the second one fails, the same button must not send the money again.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "0x00000000000000000000000000000000000000aa";
const SARRAF = "0x00000000000000000000000000000000000000a1";
const HASH = `0x${"1".repeat(64)}`;
const NEXT = `0x${"2".repeat(64)}`;
const order = { id: "o1", sarraf: SARRAF, customer: ME, direction: "off-ramp", fiat: "IRR", usdtAmount: "500000000", fiatAmount: "1000", status: "QUOTED", createdAt: 1 };
const { wallet, server, page } = vi.hoisted(() => ({
  wallet: { write: vi.fn(), sign: vi.fn(), receipt: vi.fn() },
  server: { report: vi.fn() },
  page: { state: [] as unknown[], at: 0 }, // what useState holds from one render to the next
}));
vi.mock("react", async (orig) => ({
  ...(await orig<object>()),
  useState: (first: unknown) => {
    const n = page.at++;
    if (!(n in page.state)) page.state[n] = typeof first === "function" ? first() : first;
    return [page.state[n], (v: unknown) => void (page.state[n] = v)];
  },
}));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));
vi.mock("react-router-dom", async (orig) => ({ ...(await orig<object>()), useParams: () => ({ id: "o1" }) }));
vi.mock("@tanstack/react-query", async (orig) => ({
  ...(await orig<object>()),
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
  useQuery: () => ({ data: { order, quote: { quoteId: "q1", usdtAmount: order.usdtAmount, fiatAmount: "1000" } }, refetch: async () => undefined }),
}));
vi.mock("wagmi", async (orig) => ({
  ...(await orig<object>()),
  useAccount: () => ({ address: ME, isConnected: true }),
  useConfig: () => ({}),
  usePublicClient: () => ({ getTransactionReceipt: wallet.receipt }),
  useWriteContract: () => ({ writeContractAsync: wallet.write }),
  useSignTypedData: () => ({ signTypedDataAsync: wallet.sign }),
}));
vi.mock("@/lib/connected", () => ({ whenConnected: async () => {} }));
vi.mock("@/lib/recovery/state", () => ({ useRecipientBlocked: () => false }));
vi.mock("@/components/desk/issuance-fee", () => ({ useRedeemBps: () => 20n, useRedeemPct: () => "0.2" }));
vi.mock("@/lib/hooks/use-my-rate", () => ({ useMyRate: () => ({ sarraf: SARRAF, source: "own" }) }));
vi.mock("@/lib/hooks/use-addresses", () => ({ useAddresses: () => ({ addresses: { iouToken: SARRAF }, deployed: true }) }));
vi.mock("@/lib/hooks/use-iou-balance", () => ({ useIouBalance: () => ({ byTranche: [{ sarraf: SARRAF, id: 1n, balance: 1_000_000_000n }] }) }));
vi.mock("@/lib/ramp-session", async (orig) => ({ ...(await orig<object>()), rampSessionFor: () => "t" }));
vi.mock("@/lib/ramp", async (orig) => {
  const m = await orig<{ ramp: object }>();
  return { ...m, ramp: { ...m.ramp, acceptQuote: async () => order, reportIouSent: server.report } };
});
import CashOutPage from "@/routes/consumer/cash-out/page";
import { OrderDetailPage } from "./detail";

const CashOut = (CashOutPage() as ReactElement<{ children: ReactElement }>).props.children.type as () => ReactNode;

/** Renders the page's own elements and taps the button with this label. */
async function tap(Page: () => ReactNode, label: string) {
  const buttons: { onClick: () => unknown }[] = [];
  const look = (x: ReactNode): void => {
    if (Array.isArray(x)) return x.forEach(look);
    if (!isValidElement<{ children?: ReactNode; onClick: () => unknown }>(x)) return;
    if (x.type === "button" && x.props.children === label) buttons.push(x.props);
    look(x.props.children);
  };
  page.at = 0;
  renderToString(createElement(() => (look(Page()), null)));
  await buttons[0].onClick();
}
const open = () => void (page.state = []); // a page just opened, or reloaded

beforeEach(() => {
  open();
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  wallet.write.mockReset().mockResolvedValueOnce(HASH).mockResolvedValueOnce(NEXT);
  wallet.sign.mockReset().mockRejectedValueOnce(new Error("declined")).mockResolvedValue("0x");
  wallet.receipt.mockReset().mockResolvedValue({ status: "success" });
  server.report.mockReset().mockResolvedValue({});
});

describe("a cash-out whose transfer was sent, but not reported", () => {
  it("/cash-out: the next tap only reports it", async () => {
    await tap(CashOut, "accept");
    await tap(CashOut, "sendIou");
    expect(page.state).toContain("declined");
    expect(server.report).not.toHaveBeenCalled();
    await tap(CashOut, "sendIou");
    expect(wallet.write).toHaveBeenCalledTimes(1);
    expect(server.report).toHaveBeenCalledWith("o1", expect.objectContaining({ txHash: HASH }));
  });

  it("reported, but the page still shows the order as it was: the next tap sends nothing", async () => {
    wallet.sign.mockReset().mockResolvedValue("0x");
    server.report.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("already reported"));
    await tap(OrderDetailPage, "actSendIou");
    await tap(OrderDetailPage, "actSendIou");
    expect(wallet.write).toHaveBeenCalledTimes(1);
    expect(page.state).toContain("already reported");
  });

  it("/orders/:id: the same, also after a reload and when the server refused the report", async () => {
    server.report.mockRejectedValueOnce(new Error("not found on-chain (yet)"));
    wallet.receipt.mockRejectedValue(new Error("not found"));
    for (let i = 0; i < 3; i++) {
      open();
      await tap(OrderDetailPage, "actSendIou");
    }
    expect(wallet.write).toHaveBeenCalledTimes(1);
    expect(server.report.mock.calls.map(([, b]) => b.txHash)).toEqual([HASH, HASH]);
  });

  it("sent on one page, it is reported from the other", async () => {
    await tap(CashOut, "accept");
    await tap(CashOut, "sendIou");
    open();
    await tap(OrderDetailPage, "actSendIou");
    expect(wallet.write).toHaveBeenCalledTimes(1);
    expect(server.report).toHaveBeenCalledWith("o1", expect.objectContaining({ txHash: HASH }));
  });

  it("one that the chain refused moved nothing: it is sent again", async () => {
    await tap(OrderDetailPage, "actSendIou");
    wallet.receipt.mockResolvedValue({ status: "reverted" });
    await tap(OrderDetailPage, "actSendIou");
    expect(wallet.write).toHaveBeenCalledTimes(2);
    expect(server.report).toHaveBeenCalledWith("o1", expect.objectContaining({ txHash: NEXT }));
  });
});
