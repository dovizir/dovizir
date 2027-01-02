// A self-paid operation that can still run must not be called "did not work, try again".
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
const ME = "0x00000000000000000000000000000000000000aa";
const { p } = vi.hoisted(() => ({ p: { s: [] as any[], i: 0, fx: [] as (() => void)[] } }));
const slot = (f: () => any) => { const n = p.i++; if (!(n in p.s)) p.s[n] = f(); return n; };
vi.mock("react", async (o) => ({ ...(await o<object>()),
  useState: (f: any) => { const n = slot(() => (typeof f === "function" ? f() : f)); return [p.s[n], (v: any) => void (p.s[n] = typeof v === "function" ? v(p.s[n]) : v)]; },
  useRef: (v: any) => p.s[slot(() => ({ current: v }))],
  useEffect: (fn: () => any, deps: any[]) => { const n = slot(() => ({ deps: null })); const e = p.s[n]; if (!e.deps || deps.some((d, i) => d !== e.deps[i])) p.fx.push(() => { e.deps = deps; fn(); }); } }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k }));
vi.mock("wagmi", async (o) => ({ ...(await o<object>()), useAccount: () => ({ address: ME }), useSignTypedData: () => ({}), useWriteContract: () => ({ writeContractAsync: vi.fn() }), usePublicClient: () => ({}) }));
vi.mock("@/lib/embedded/send", () => ({ finish: async () => null })); // one still in the bundler without an end time
import { getChainId } from "@dovizir/sdk";
import { keepOp, nameOfAction, pendingOps } from "@/lib/embedded/pending";
import { sponsorMessage } from "@/lib/embedded/sponsor-message";
import { sentKey } from "./sent";
import { useTx } from "./use-v1d";
it("the page opened after a reload does not say 'try again' about one that can still run", async () => {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  keepOp(ME, { hash: `0x${"a".repeat(64)}`, nonce: 4n, block: 1n, at: Date.now() - 60_000, what: nameOfAction(sentKey(getChainId(), ME, "order.1")), fee: 1n, tip: 1n });
  const show = () => { let r!: ReturnType<typeof useTx>; p.i = 0; renderToString(createElement(() => ((r = useTx("order.1")), null))); p.fx.splice(0).forEach((f) => f()); return r; };
  show();
  await new Promise((r) => setTimeout(r, 20));
  expect(pendingOps(ME)).toHaveLength(1);
  expect(show().state.error).not.toBe(sponsorMessage("ended"));
});
