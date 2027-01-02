// Paying a handle without its address: what the phone keeps, shows and sends.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData } from "viem";
import { iouTokenAbi, sealedPayData, sealKeyOf } from "@dovizir/sdk";
import { SealedPaymentView } from "@/components/sealed-payment";
import { V1hConfirmPayment } from "@/components/v1h-confirm-payment";
import { loadPaid, rememberPaid } from "@/lib/v1h/recipient";
import { addSealed, loadSealed, NEVER_SENT_S, sealedStatus, settleSealed, type SealedItem, type SealedStatus } from "./pending";

const LOCALES = ["en", "tr", "ar", "fa", "ur", "fa-AF", "ckb", "ps"] as const;
const messages = (l: string) => JSON.parse(readFileSync(join(__dirname, `../../messages/${l}.json`), "utf8"));
const ME = `0x${"a1".repeat(20)}` as const;
const item = (o: Partial<SealedItem> = {}): SealedItem => ({ seal: `0x${"5e".repeat(32)}`, id: "77", amount: "5000000", ref: "r".repeat(32), handle: "sara-k", at: 1000, ...o });

beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (x: string) => m.get(x) ?? null, setItem: (x: string, v: string) => void m.set(x, v) });
});

describe("what became of a payment, from the contract's word alone", () => {
  it("reads every state", () => {
    expect(sealedStatus(0n, 5)).toEqual({ kind: "sending" });
    expect(sealedStatus(1n, 5)).toEqual({ kind: "delivered" });
    expect(sealedStatus(2n, 5)).toEqual({ kind: "returned" });
    expect(sealedStatus(1_600n, 1_599)).toEqual({ kind: "waiting", refundAt: 1_600 });
    expect(sealedStatus(1_600n, 1_600)).toEqual({ kind: "due" });
  });

  it("only a payment that arrived counts as 'paid before'", () => {
    for (const s of [{ kind: "waiting", refundAt: 9 }, { kind: "due" }, { kind: "returned" }, { kind: "sending" }] as SealedStatus[]) {
      addSealed(ME, item());
      expect(settleSealed(ME, item(), s, 1001)).toBe(false);
      expect(loadPaid(ME)).toEqual([]);
      expect(loadSealed(ME)).toHaveLength(1);
    }
    expect(settleSealed(ME, item(), { kind: "delivered" }, 1001)).toBe(true);
    expect(loadPaid(ME)).toEqual([{ ref: item().ref, handle: "sara-k" }]);
    expect(loadSealed(ME)).toEqual([]);
  });

  it("one the network never saw is forgotten after an hour", () => {
    addSealed(ME, item());
    expect(settleSealed(ME, item(), { kind: "sending" }, 1000 + NEVER_SENT_S + 1)).toBe(true);
    expect(loadSealed(ME)).toEqual([]);
  });

  it("ignores rows that are not payments", () => {
    localStorage.setItem(`dovizir.sealed.${ME}`, JSON.stringify([item(), { seal: "x" }, null, { ...item(), amount: "-1" }]));
    expect(loadSealed(ME)).toEqual([item()]);
  });
});

describe("the payer's call", () => {
  it("names the contract and the seal, never the recipient", () => {
    const sealedPay = `0x${"5e".repeat(20)}` as const;
    const data = sealedPayData(sealedPay, { payer: ME, id: 77n, amount: 5n }, item().seal);
    const { functionName, args } = decodeFunctionData({ abi: iouTokenAbi, data });
    expect(functionName).toBe("safeTransferFrom");
    expect(args).toMatchObject([expect.stringMatching(new RegExp(ME, "i")), expect.stringMatching(new RegExp(sealedPay, "i")), 77n, 5n, item().seal]);
    expect(sealKeyOf({ payer: ME, id: 77n, amount: 5n }, item().seal)).not.toBe(sealKeyOf({ payer: ME, id: 77n, amount: 6n }, item().seal));
  });

  it("the pay screen asks for a seal unless the server named an account, and keeps the payment before sending it", () => {
    const s = readFileSync(join(__dirname, "../../components/v1c-pay.tsx"), "utf8");
    expect(s.indexOf("addSealed(address, item)")).toBeGreaterThan(s.indexOf("await askSeal("));
    expect(s.indexOf("await sendAs(sealedRequest")).toBeGreaterThan(s.indexOf("addSealed(address, item)"));
    expect(s.match(/request\(to\.account/g)).toHaveLength(1);
    // One whose page was closed is looked for before a new seal is asked for: two seals are two payments.
    expect(s.indexOf("await finish(address, earlier, ")).toBeGreaterThan(0);
    expect(s.indexOf("await finish(address, earlier, ")).toBeLessThan(s.indexOf("await askSeal("));
  });
});

const html = (locale: string, node: React.ReactElement) =>
  renderToStaticMarkup(createElement(IntlProvider, { locale, messages: messages(locale), timeZone: "UTC", onError: (e: Error) => { throw e; }, children: node }));

describe("what the payer reads while it waits", () => {
  const view = (locale: string, status: SealedStatus) =>
    html(locale, createElement(SealedPaymentView, { item: item(), status, state: "idle", onTakeBack: () => {}, onSeen: () => {} }));

  it.each(LOCALES)("says where the money is in every state (%s)", (l) => {
    const m = messages(l).sealed;
    expect(view(l, { kind: "sending" })).toContain(m.sending);
    expect(view(l, { kind: "returned" })).toContain(m.returned.replace(/'/g, "&#x27;"));
    expect(view(l, { kind: "waiting", refundAt: 1_800_000_000 })).toContain("role=\"status\"");
    expect(view(l, { kind: "waiting", refundAt: 1_800_000_000 })).not.toContain("{time}");
  });

  it.each(LOCALES)("a returned payment reads the same whatever the reason: one sentence, nothing about the other person (%s)", (l) => {
    const m = messages(l);
    expect(m.sealed.returned.match(/[.!?\u061f\u06d4]/g)).toHaveLength(1);
    const shown = view(l, { kind: "returned" });
    expect(shown.match(/<p role="status">(.*?)<\/p>/)![1]).toBe(m.sealed.returned.replace(/'/g, "&#x27;"));
  });

  it("offers to take the money back only once that is allowed", () => {
    for (const s of [{ kind: "sending" }, { kind: "waiting", refundAt: 9 }, { kind: "returned" }] as SealedStatus[])
      expect(view("en", s)).not.toContain("sealed-take-back");
    expect(view("en", { kind: "due" })).toContain("sealed-take-back");
  });
});

describe("the warnings work without an address", () => {
  const confirm = (ref: string, handle: string | null) =>
    html("en", createElement(V1hConfirmPayment, {
      me: ME, recipient: { ref, code: "123456", handle, sarraf: null }, amount: 1n, memo: "", onCancel: () => {}, onConfirm: () => {},
    }));

  it("first payment, known person, moved handle, look-alike", () => {
    expect(confirm("r1", "ali-shop")).toContain("first-time");
    rememberPaid(ME, { ref: "r1", handle: "ali-shop" });
    const known = confirm("r1", "ali-shop");
    expect(known).not.toContain("first-time");
    expect(known).not.toContain("lookalike-warning");
    expect(confirm("r2", "ali-shop")).toContain(messages("en").v1h.movedTitle);
    expect(confirm("r3", "a1i-shop")).toContain(messages("en").v1h.lookalikeTitle);
  });
});
