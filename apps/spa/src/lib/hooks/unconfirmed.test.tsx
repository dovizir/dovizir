// Orders paid from a phone account: each goes out under its own name, so that
// an order is paid once however often it is tried, and two alike are told apart.
import { createElement } from "react";
import { encodeFunctionData } from "viem";
import { renderToString } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
const ME = "0x00000000000000000000000000000000000000aa";
const { write, page } = vi.hoisted(() => ({ write: vi.fn(), page: { state: [] as unknown[], at: 0 } }));
vi.mock("react", async (o) => ({ ...(await o<object>()), useState: (f: unknown) => { const n = page.at++; if (!(n in page.state)) page.state[n] = typeof f === "function" ? f() : f; return [page.state[n], (v: unknown) => void (page.state[n] = typeof v === "function" ? v(page.state[n]) : v)]; } }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));
vi.mock("wagmi", async (o) => ({ ...(await o<object>()), useAccount: () => ({ address: ME, isConnected: true }), usePublicClient: () => ({}), useSignTypedData: () => ({}), useWriteContract: () => ({ writeContractAsync: write, isPending: false }) }));
vi.mock("@/lib/hooks/use-addresses", () => ({ useAddresses: () => ({ addresses: { iouToken: ME, reservePool: ME }, v1: {}, deployed: true }) }));
vi.mock("./use-addresses", () => ({ useAddresses: () => ({ addresses: { iouToken: ME, reservePool: ME }, v1: {}, deployed: true }) }));
vi.mock("./use-iou-balance", () => ({ useIouBalance: () => ({ byTranche: [{ id: 1n, sarraf: ME, balance: 10n ** 12n }] }) }));
vi.mock("@/lib/v1ui/use-account-input", async (o) => ({ ...(await o<object>().catch(() => ({}))) }));
import { sponsorMessage, unconfirmed } from "@/lib/embedded/sponsor-message";
import { keepOp, nameOf } from "@/lib/embedded/pending";
import { useIssue } from "./use-issue";
import { useSend } from "./use-send";
const unsure = () => Object.assign(new Error("An unknown RPC error occurred."), { details: sponsorMessage("unconfirmed") });
const names: string[] = [];
beforeEach(() => {
  page.state = []; page.at = 0;
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  names.length = 0;
  write.mockReset().mockImplementation(async (request) => {
    const name = nameOf([{ to: request.address, data: encodeFunctionData(request) }]);
    names.push(name.what);
    keepOp(ME, { hash: `0x${String(names.length).repeat(64)}`, nonce: 1n, validUntil: 9n, block: 1n, at: Date.now(), ...name, fee: 1n, tip: 1n });
    throw unsure();
  });
});
function hook<T>(f: () => T): T { let r!: T; page.at = 0; renderToString(createElement(() => ((r = f()), null))); return r; }

it("a desk order: the same name each time, another for the next order with the same customer and amount", async () => {
  for (const id of ["o1", "o1", "o2"]) expect(unconfirmed(await hook(() => useIssue(id)).issue(ME, 5n).catch((x) => x))).toBe(true);
  expect(names[0]).toBe(names[1]);
  expect(names[2]).not.toBe(names[0]);
});

it("a desk order shows that it was sent, also when nobody could confirm it", async () => {
  expect(hook(() => useIssue("o1")).sent).toBe(false);
  await hook(() => useIssue("o1")).issue(ME, 5n).catch(() => {});
  expect(hook(() => useIssue("o1")).sent).toBe(true);
  expect(hook(() => useIssue("o2")).sent).toBe(false);
});

it("a cash-out: the same", async () => {
  for (const id of ["o1", "o1", "o2"]) {
    const o = { id, sarraf: ME, usdtAmount: "5" } as never;
    expect(unconfirmed(await hook(() => useSend()).sendForOrder(o, async () => {}).catch((x) => x))).toBe(true);
  }
  expect(names[0]).toBe(names[1]);
  expect(names[2]).not.toBe(names[0]);
});
