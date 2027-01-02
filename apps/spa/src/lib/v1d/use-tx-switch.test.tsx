// The same form shows order A, then order B: what was said of A does not hold for B.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
const ME = "0x00000000000000000000000000000000000000aa";
const { write, p } = vi.hoisted(() => ({ write: vi.fn(), p: { s: [] as any[], i: 0, fx: [] as (() => void)[] } }));
const slot = (f: () => any) => { const n = p.i++; if (!(n in p.s)) p.s[n] = f(); return n; };
vi.mock("react", async (o) => ({ ...(await o<object>()),
  useState: (f: any) => { const n = slot(() => (typeof f === "function" ? f() : f)); return [p.s[n], (v: any) => void (p.s[n] = typeof v === "function" ? v(p.s[n]) : v)]; },
  useRef: (v: any) => p.s[slot(() => ({ current: v }))],
  useEffect: (fn: () => any, deps: any[]) => { const n = slot(() => ({ deps: null, off: null })); const e = p.s[n]; if (!e.deps || deps.some((d, i) => d !== e.deps[i])) p.fx.push(() => { e.off?.(); e.deps = deps; e.off = fn() ?? null; }); } }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k }));
vi.mock("wagmi", async (o) => ({ ...(await o<object>()), useAccount: () => ({ address: ME }), useSignTypedData: () => ({}), useWriteContract: () => ({ writeContractAsync: write }),
  usePublicClient: () => ({ waitForTransactionReceipt: async ({ hash }: any) => ({ status: "success", transactionHash: hash }), getTransaction: async () => ({ from: ME, nonce: 1 }) }) }));
import { useReportedTx } from "./use-reported-tx";
const show = (id: string) => { let r!: ReturnType<typeof useReportedTx>; p.i = 0; renderToString(createElement(() => ((r = useReportedTx(`toman.order.${id}`, async () => {})), null))); p.fx.splice(0).forEach((f) => f()); return r; };
it("funding A does not lock B", async () => {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  write.mockResolvedValue(`0x${"1".repeat(64)}`);
  expect(show("B").locked).toBe(false);
  p.s = [];
  await show("A").send({} as never);
  show("B");
  const b = show("B");
  expect([b.state.status, b.locked, b.unreported]).toEqual(["idle", false, false]);
});
