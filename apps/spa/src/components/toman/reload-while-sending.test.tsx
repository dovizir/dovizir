// A phone account's wallet gives the transaction only once it is mined. A page
// closed before that must still know of it: not pay again, and report it.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { encodeFunctionData, type Hex } from "viem";
import { beforeEach, expect, it, vi } from "vitest";

const ME = "0x00000000000000000000000000000000000000aa";
const ESCROW = "0x00000000000000000000000000000000000000e5";
const HASH = `0x${"1".repeat(64)}` as const;
const NEXT = `0x${"2".repeat(64)}`;
const { wallet, server, chain, page } = vi.hoisted(() => ({
  wallet: { write: vi.fn(), wait: vi.fn() },
  server: { fetch: vi.fn() },
  chain: { finish: vi.fn() },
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
vi.mock("@/lib/embedded/send", () => ({ finish: chain.finish }));
import { dropOps, handOver, keepOp, nameOf, pendingOps, type PendingOp } from "@/lib/embedded/pending";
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

const store = new Map<string, string>();
beforeEach(() => {
  reload();
  const m = store;
  m.clear();
  chain.finish.mockReset();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  vi.stubGlobal("fetch", server.fetch);
  wallet.write.mockReset().mockResolvedValueOnce(HASH).mockResolvedValueOnce(NEXT);
  wallet.wait.mockReset().mockImplementation(async ({ hash }: { hash: string }) => ({ status: "success", transactionHash: hash }));
  server.fetch.mockReset().mockResolvedValue(answer(200, {}));
});

/** send.ts signs and remembers; nobody answers any more. */
const signs = (request: any): PendingOp => {
  const op: PendingOp = { hash: `0x${"a".repeat(64)}`, nonce: 1n, validUntil: 9n, block: 1n, at: Date.now(), ...nameOf([{ to: request.address, data: encodeFunctionData(request) }]), fee: 1n, tip: 1n };
  keepOp(ME, op);
  return op;
};
const closedWhileSending = () => wallet.write.mockReset().mockImplementationOnce((request) => (signs(request), new Promise(() => {}))).mockResolvedValue(NEXT);
const unsure = () => Object.assign(new Error("An unknown RPC error occurred."), { details: sponsorMessage("unconfirmed") });
const settled = () => new Promise((r) => setTimeout(r, 20));
/** The chain shows that it went through, as send.ts files it. */
const wentThrough = async (_: Hex, op: PendingOp) => {
  handOver(op, HASH);
  dropOps(ME, () => true);
  return HASH;
};
const toQuote = async (id = "q1") => {
  find(Buy, "settle-hawala-amount")!.onChange({ target: { value: "29100000" } });
  server.fetch.mockResolvedValueOnce(answer(200, { ...quote, quote: id }));
  await tap(Buy, "settle-hawala-quote");
};

it("a sale: the same payment is waited for and reported, not made again", async () => {
  closedWhileSending();
  void tap(Sale, "sell-confirm");
  await settled();
  reload();
  chain.finish.mockImplementation(wentThrough);
  await tap(Sale, "sell-confirm");
  await settled();
  expect(wallet.write).toHaveBeenCalledTimes(1);
  expect(pendingOps(ME)).toEqual([]);
  expect(reports()).toEqual([{ txHash: HASH }]);
});

it("hawala for toman: it is reported with the quote it was made for, whatever is asked for since", async () => {
  await toQuote();
  closedWhileSending();
  void tap(Buy, "settle-hawala-pay");
  await settled();
  reload();
  chain.finish.mockImplementation(wentThrough);
  await toQuote("q2");
  await tap(Buy, "settle-hawala-pay");
  await settled();
  expect(wallet.write).toHaveBeenCalledTimes(1);
  expect(reports()).toEqual([{ txHash: HASH, quote: "q1" }]);
});

it("nobody could confirm it: after a reload it is still not made again", async () => {
  wallet.write.mockReset().mockImplementationOnce(async (request) => {
    signs(request);
    throw unsure();
  }).mockResolvedValue(NEXT);
  await tap(Sale, "sell-confirm");
  expect(find(Sale, "sell-confirm")!.disabled).toBe(true);
  reload();
  chain.finish.mockRejectedValue(new Error(sponsorMessage("unconfirmed")));
  await tap(Sale, "sell-confirm");
  await settled();
  expect(find(Sale, "sell-confirm")!.disabled).toBe(true);
  expect(wallet.write).toHaveBeenCalledTimes(1);
});

it("it never ran: it is offered, and made, again", async () => {
  closedWhileSending();
  void tap(Sale, "sell-confirm");
  await settled();
  reload();
  chain.finish.mockImplementation(async () => (dropOps(ME, () => true), null));
  await tap(Sale, "sell-confirm");
  await settled();
  await tap(Sale, "sell-confirm");
  expect(wallet.write).toHaveBeenCalledTimes(2);
});

it("one that may wait for ever does not lock it: the next takes its place", async () => {
  wallet.write.mockReset().mockImplementationOnce(async (request) => {
    keepOp(ME, { ...signs(request), validUntil: undefined, at: Date.now() - 11 * 60_000 });
    throw unsure();
  }).mockResolvedValue(NEXT);
  await tap(Sale, "sell-confirm");
  reload();
  await tap(Sale, "sell-confirm");
  expect(wallet.write).toHaveBeenCalledTimes(2);
});
