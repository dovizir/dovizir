// The counter: while nobody knows how a payment ended, the same one is not offered again.
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
const ME = "0x00000000000000000000000000000000000000aa";
const { write, page } = vi.hoisted(() => ({ write: vi.fn(), page: { state: [] as unknown[], at: 0 } }));
vi.mock("react", async (o) => ({ ...(await o<object>()), useState: (f: unknown) => { const n = page.at++; if (!(n in page.state)) page.state[n] = typeof f === "function" ? f() : f; return [page.state[n], (v: unknown) => void (page.state[n] = v)]; } }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));
vi.mock("wagmi", async (o) => ({ ...(await o<object>()), useAccount: () => ({ address: ME, isConnected: true }), usePublicClient: () => ({}), useSignTypedData: () => ({}), useWriteContract: () => ({ writeContractAsync: write }) }));
vi.mock("@/lib/hooks/use-addresses", () => ({ useAddresses: () => ({ addresses: { reservePool: ME }, v1: {}, deployed: true }) }));
vi.mock("@/lib/recovery/state", () => ({ useRecipientBlocked: () => false }));
vi.mock("@/lib/v1d/use-account-input", () => ({ useAccountInput: (x: string) => (x ? { state: "found", address: x } : { state: "empty" }) }));
vi.mock("@/components/v1d-ledger", () => ({ useSarrafState: () => ({ data: { held: 10n ** 12n } }) }));
vi.mock("@/components/desk/issuance-fee", () => ({ IssuanceFeeCard: () => null }));
vi.mock("@/components/desk/cost-claims", () => ({ CostClaimsCard: () => null }));
vi.mock("@/components/desk/cert-notice", () => ({ CertNotice: () => null }));
vi.mock("@/components/desk/counter-cash-out", () => ({ CounterCashOut: () => null, DeskPayCode: () => null }));
vi.mock("@/components/help/help-link", () => ({ HelpLink: () => null }));
vi.mock("@/components/v1d-scan", () => ({ ScanButton: () => null }));
import CounterPage from "./page";
import { sponsorMessage } from "@/lib/embedded/sponsor-message";
function find(pred: (e: any) => boolean) { let r: any; const look = (x: ReactNode): void => { if (Array.isArray(x)) return x.forEach(look); if (!isValidElement(x)) return; if (pred(x)) r ??= x.props; look((x.props as any).children); }; page.at = 0; renderToString(createElement(() => (look(CounterPage()), null))); return r; }
it("the button waits until something else is typed", async () => {
  write.mockRejectedValue(Object.assign(new Error("An unknown RPC error occurred."), { details: sponsorMessage("unconfirmed") }));
  find((e) => e.props.placeholder === "handleOrAddress").onChange({ target: { value: ME } });
  find((e) => e.props.placeholder === "0.00").onChange({ target: { value: "50" } });
  const b = () => find((e) => e.type === "button" && e.props.children === "counterIssue");
  await b().onClick();
  expect(page.state).toContainEqual(expect.objectContaining({ unknown: true }));
  expect(b().disabled).toBe(true);
  // Another payment is typed.
  find((e) => e.props.placeholder === "0.00").onChange({ target: { value: "60" } });
  expect(b().disabled).toBe(false);
});
