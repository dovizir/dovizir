// A payment that nobody could confirm may have gone through. No screen that
// moves money may call it failed and offer it again.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "0x00000000000000000000000000000000000000aa";
const SHOP = "0x00000000000000000000000000000000000000a1";
const { wallet, page, who } = vi.hoisted(() => ({
  wallet: { write: vi.fn() },
  page: { state: [] as unknown[], at: 0 }, // what useState holds from one render to the next
  who: { account: "" as string | null },
}));
vi.mock("react", async (orig) => ({
  ...(await orig<object>()),
  useState: (first: unknown) => {
    const n = page.at++;
    if (!(n in page.state)) page.state[n] = typeof first === "function" ? first() : first;
    return [page.state[n], (v: unknown) => void (page.state[n] = v)];
  },
}));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));
vi.mock("react-router-dom", async (orig) => ({ ...(await orig<object>()), Link: () => null, useNavigate: () => () => {}, useSearchParams: () => [new URLSearchParams()] }));
vi.mock("@tanstack/react-query", async (orig) => ({
  ...(await orig<object>()),
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
  useQueries: () => [],
}));
vi.mock("wagmi", async (orig) => ({
  ...(await orig<object>()),
  useAccount: () => ({ address: ME, isConnected: true }),
  usePublicClient: () => ({}),
  useWriteContract: () => ({ writeContractAsync: wallet.write, isPending: false }),
}));
const addresses = { addresses: { iouToken: SHOP, reservePool: SHOP }, v1: {}, deployed: true };
const balance = { total: 1_000_000_000n, byTranche: [{ sarraf: SHOP, id: 1n, balance: 1_000_000_000n }] };
vi.mock("@/lib/hooks/use-addresses", () => ({ useAddresses: () => addresses }));
vi.mock("@/lib/hooks/use-iou-balance", () => ({ useIouBalance: () => balance }));
vi.mock("@/lib/v1c/hooks", () => ({ useMySarraf: () => SHOP }));
vi.mock("@/lib/recovery/state", () => ({ useRecipientBlocked: () => false }));
vi.mock("@/lib/sealed/use-sealed", () => ({ useSealed: () => ({ me: ME, rows: [], refetch: async () => undefined }), useTakeBack: () => ({}) }));
vi.mock("@/components/desk/issuance-fee", () => ({ useRedeemBps: () => 20n, useRedeemPct: () => "0.2" }));
vi.mock("@/components/sealed-payment", () => ({ SealedPayments: () => null }));
vi.mock("@/lib/sealed/flag", () => ({ SEALED_PAY: true, SEALED_PAY_ADDRESS: "0x00000000000000000000000000000000000000e5" }));
vi.mock("@/lib/directory", async (orig) => ({
  ...(await orig<object>()),
  useResolve: () => async () => ({ account: who.account, ref: "r", handle: "ali-shop" }),
  useSeal: () => async () => `0x${"5".repeat(64)}`,
}));
import { V1cPay } from "@/components/v1c-pay";
import { V1hConfirmPayment } from "@/components/v1h-confirm-payment";
import { SealedPayments } from "@/components/sealed-payment";
import RedeemPage from "@/routes/consumer/redeem/page";
import { sponsorMessage, unconfirmed } from "./sponsor-message";

/** As wagmi hands it over: our connector's words are in `details`. */
const lost = () => Object.assign(new Error("An unknown RPC error occurred."), { details: sponsorMessage("unconfirmed") });

function render(C: () => ReactNode) {
  const els: ReactElement<Record<string, any>>[] = [];
  const look = (x: ReactNode): void => {
    if (Array.isArray(x)) return x.forEach(look);
    if (!isValidElement(x)) return;
    els.push(x as never);
    look((x.props as { children?: ReactNode }).children);
  };
  page.at = 0;
  renderToString(createElement(() => (look(C()), null)));
  return {
    button: (label: string) => els.find((e) => e.type === "button" && e.props.children === label)?.props,
    of: (type: unknown) => els.find((e) => e.type === type)?.props,
    says: (key: string) => els.some((e) => e.props.children === key),
  };
}
const Pay = () => V1cPay({ initial: { to: "@ali-shop", amount: "50", memo: "" } });
const pay = async () => {
  await render(Pay).button("payNow")!.onClick();
  await render(Pay).of(V1hConfirmPayment)!.onConfirm({ handle: "ali-shop" });
};

beforeEach(() => {
  page.state = [];
  who.account = SHOP;
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  wallet.write.mockReset().mockRejectedValue(lost());
});

describe("a payment nobody could confirm", () => {
  it("is recognised also when it is wrapped; another refusal is not", () => {
    expect(unconfirmed(new Error("outer", { cause: lost() }))).toBe(true);
    for (const e of [new Error("user rejected"), undefined, "x"]) expect(unconfirmed(e)).toBe(false);
  });

  it("/pay: says so, and the payment is not offered again", async () => {
    await pay();
    const p = render(Pay);
    expect(p.says("txUnknown")).toBe(true);
    expect(p.says("payFailed")).toBe(false);
    expect(p.button("payNow")).toBeUndefined();
  });

  it("/pay to somebody without a known account: what the contract says about it is shown too", async () => {
    who.account = null;
    await pay();
    expect(render(Pay).of(SealedPayments)).toBeDefined();
  });

  it("/pay: one that was refused is still a failure, and can be tried again", async () => {
    wallet.write.mockRejectedValue(new Error("user rejected"));
    await pay();
    const p = render(Pay);
    expect(p.says("payFailed")).toBe(true);
    expect(p.button("payNow")!.disabled).toBe(false);
  });

  it("/redeem: says so, and the amount has to be typed again", async () => {
    const R = () => RedeemPage();
    const field = () => {
      let change: ((v: string) => void) | undefined;
      page.at = 0;
      const look = (x: ReactNode): void => {
        if (Array.isArray(x)) return x.forEach(look);
        if (!isValidElement<{ id?: string; onChange?: (v: string) => void; children?: ReactNode }>(x)) return;
        if (x.props.id === "redeem-amount") change = x.props.onChange;
        look(x.props.children);
      };
      renderToString(createElement(() => (look(R()), null)));
      return change!;
    };
    field()("50");
    await render(R).button("redeemNow")!.onClick();
    const p = render(R);
    expect(p.says("txUnknown")).toBe(true);
    expect(p.says("error")).toBe(false);
    expect(p.button("redeemNow")!.disabled).toBe(true);
    expect(wallet.write).toHaveBeenCalledTimes(1);
  });
});
