// The account-takeover defences: add-device confirmation, owner removal rules,
// recovery consent, recipient warnings and desk-side join verification.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { encodeAbiParameters, verifyTypedData } from "viem";
import { buildJoinRequestTypedData } from "@dovizir/sdk";
import { codeMatches, deviceCode } from "./confirm-code";
import { decodeOwner, removable, type Owner } from "./owners";
import { checkRecipient, loadPaid, rememberPaid, skeleton } from "./recipient";
import { loadChoice, saveChoice } from "./recovery-choice";
import { verifyJoinRequest, type JoinRow } from "./verify-join";

const src = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");

const k = (n: string) => ({ x: `0x${n.repeat(64)}` as const, y: `0x${n.repeat(64)}` as const });
const MODULE = `0x${"cc".repeat(20)}` as const;
const passkey = (i: number, n: string): Owner => decodeOwner(i, `0x${n.repeat(128)}`)!;
const addrOwner = (i: number, a: `0x${string}`): Owner => decodeOwner(i, encodeAbiParameters([{ type: "address" }], [a]))!;

beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (x: string) => m.get(x) ?? null, setItem: (x: string, v: string) => void m.set(x, v) });
});

describe("1. adding a device", () => {
  it("the typed code accepts Persian and Arabic-Indic digits, nothing else", () => {
    const code = deviceCode(k("a"));
    expect(code).toMatch(/^\d{4}$/);
    const fa = code.replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
    const ar = code.replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]);
    for (const typed of [code, fa, ar, ` ‏${fa} `]) expect(codeMatches(typed, code)).toBe(true);
    for (const typed of ["", code.slice(1), `${code}0`]) expect(codeMatches(typed, code)).toBe(false);
  });
  it("no key can arrive by URL: the add-device code never reads the location", () => {
    for (const f of ["components/v1h-devices.tsx", "routes/consumer/security/page.tsx"])
      expect(src(f)).not.toMatch(/useSearchParams|URLSearchParams|location\.(search|hash|href)|useLocation/);
  });
  it("owners: the module, this device and the last passkey are never removable", () => {
    const mine = passkey(0, "a");
    const other = passkey(2, "b");
    const mod = addrOwner(1, MODULE);
    const stray = addrOwner(3, `0x${"dd".repeat(20)}`);
    const all = [mine, mod, other, stray];
    expect(removable(mod, all, k("a"), MODULE)).toBe("recovery");
    expect(removable(mine, all, k("a"), MODULE)).toBe("thisDevice");
    expect(removable(other, all, k("a"), MODULE)).toBe("ok");
    expect(removable(stray, all, k("a"), MODULE)).toBe("ok");
    expect(removable(mine, [mine, mod], k("a"), MODULE)).toBe("lastPasskey");
    expect(removable(other, all, null, MODULE)).toBe("unknownDevice");
    expect(removable(other, all, k("9"), MODULE)).toBe("unknownDevice");
    expect(decodeOwner(4, "0x")).toBeNull();
  });
});

describe("2. recovery consent", () => {
  it("nothing in the wallet connector can switch recovery on", () => {
    expect(src("lib/embedded/connector.ts")).not.toMatch(/setRecoverer/);
  });
  it("the choice is stored per account and sarraf", () => {
    saveChoice("0xAA", "0xB1", "off");
    expect(loadChoice("0xaa", "0xb1")).toBe("off");
    expect(loadChoice("0xaa", "0xb2")).toBeNull();
  });
  it("turning it on says who gets control, in fa and en", () => {
    for (const [l, word] of [["en", "control your money"], ["fa", "اختیار پول"]] as const) {
      const m = JSON.parse(src(`messages/${l}.json`));
      expect(m.v1h.consentOnBody).toContain(word);
      expect(m.v1c.recoveryChoiceOn).toContain(word);
    }
  });
});

describe("3. recipient confirmation", () => {
  const ali = { ref: "a".repeat(32), handle: "ali-shop" };
  const other = (handle: string, ref = "b".repeat(32)) => ({ ref, handle });

  it("confusable handles collapse together", () => {
    for (const h of ["a1i-shop", "aii-shop", "alishop", "a1i-sh0p", "ali-5hop"]) expect(skeleton(h)).toBe(skeleton("ali-shop"));
    expect(skeleton("rnina")).toBe(skeleton("mina"));
    expect(skeleton("reza")).not.toBe(skeleton("ali"));
  });
  it("marks first-time and lookalike recipients, not the real one", () => {
    expect(checkRecipient(ali, [])).toEqual({ firstTime: true, lookalike: null, handleMoved: null });
    expect(checkRecipient(ali, [ali])).toEqual({ firstTime: false, lookalike: null, handleMoved: null });
    expect(checkRecipient(other("a1i-shop"), [ali]).lookalike).toEqual(ali);
    expect(checkRecipient(other("ali-sh0p"), [ali]).lookalike).toEqual(ali);
    expect(checkRecipient(other("reza"), [ali]).lookalike).toBeNull();
  });
  it("flags a handle that changed owner; the same account under a new handle is still known", () => {
    expect(checkRecipient(other("ali-shop"), [ali]).handleMoved).toEqual(ali);
    expect(checkRecipient({ ...ali, handle: "ali-new" }, [ali])).toEqual({ firstTime: false, lookalike: null, handleMoved: null });
  });
  it("rows from before refs: look-alikes still warn, no false alarm, and the address leaves the phone", () => {
    const address = `0x${"1".repeat(40)}`;
    localStorage.setItem("dovizir.paid.0xme", JSON.stringify([{ address, handle: "ali-shop" }, { address, handle: "" }]));
    const paid = loadPaid("0xme");
    expect(paid).toEqual([{ ref: "", handle: "ali-shop" }]);
    expect(localStorage.getItem("dovizir.paid.0xme")).not.toContain("0x");
    expect(checkRecipient(ali, paid)).toEqual({ firstTime: true, lookalike: null, handleMoved: null });
    expect(checkRecipient(other("a1i-shop"), paid).lookalike).toEqual({ ref: "", handle: "ali-shop" });
    rememberPaid("0xme", ali);
    expect(loadPaid("0xme")).toEqual([ali]);
  });
  it("remembers who was paid, per account", () => {
    rememberPaid("0xme", ali);
    rememberPaid("0xME", ali);
    expect(loadPaid("0xme")).toEqual([ali]);
    expect(loadPaid("0xyou")).toEqual([]);
  });
  it("the send button never writes by itself: only the confirmation screen does", () => {
    const s = src("components/v1c-pay.tsx");
    expect(s).toContain("onClick={review}");
    expect(s).toContain("onConfirm={pay}");
    expect(s).not.toMatch(/onClick=\{pay\}/);
  });
});

describe("4. desk verifies join requests", () => {
  const member = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const attacker = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
  const DESK = `0x${"11".repeat(20)}` as const;
  const GUARD = `0x${"33".repeat(20)}` as const;
  const verify = (x: never) => verifyTypedData(x as never);

  async function row(): Promise<JoinRow> {
    const m = { account: member.address, sarraf: DESK, name: "Sara", issuedAt: 1_800_000_000n };
    const signature = await member.signTypedData(buildJoinRequestTypedData(m, 31337, GUARD) as never);
    return { account: member.address, name: "Sara", issuedAt: 1_800_000_000, signature };
  }

  it("accepts the signed request and refuses anything the indexer changed", async () => {
    const r = await row();
    const check = (o: Partial<JoinRow>, desk: `0x${string}` = DESK) => verifyJoinRequest({ ...r, ...o }, desk, 31337, GUARD, verify);
    expect(await check({})).toBe(true);
    expect(await check({ account: attacker.address })).toBe(false); // the swap
    expect(await check({ name: "Someone else" })).toBe(false);
    expect(await check({ signature: undefined })).toBe(false);
    expect(await check({}, GUARD)).toBe(false); // another desk's request
    expect(await verifyJoinRequest(r, DESK, 31337, GUARD, async () => { throw new Error("rpc"); })).toBe(false);
  });
});
