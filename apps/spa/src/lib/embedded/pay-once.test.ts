// One payment asked for twice, and two payments that look the same: found by a review.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStore, fakeAccount, ME, network } from "./fake-network";

const CUSTOMER = "0x00000000000000000000000000000000000000a1" as const;
const POOL = "0x00000000000000000000000000000000000000b1" as const;
const ALI = [{ to: CUSTOMER }] as const;
const MINUTE = 60_000;
const env = vi.hoisted(() => ({ write: null as any }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k }));
vi.mock("wagmi", async (o) => ({
  ...(await o<object>()),
  useAccount: () => ({ address: ME }),
  usePublicClient: () => ({
    waitForTransactionReceipt: async ({ hash }: any) => ({ status: "success", transactionHash: hash }),
    getTransaction: async () => ({ from: ME, nonce: 1 }),
  }),
  useWriteContract: () => ({ writeContractAsync: env.write, isPending: false }),
}));
vi.mock("@/lib/hooks/use-addresses", () => ({ useAddresses: () => ({ addresses: { reservePool: POOL }, deployed: true }) }));

let w: ReturnType<typeof network>;
let account: any;
async function tab() {
  vi.resetModules();
  const t = { send: await import("./send"), ops: await import("./pending"), issue: await import("@/lib/hooks/use-issue"), words: await import("./sponsor-message"), notice: await import("@/components/earlier-send") };
  const { encodeFunctionData } = await import("viem");
  // What wagmi + connector.ts do with a write.
  const write = async (r: any) => t.send.sendFromAccount(account, [{ to: r.address, data: encodeFunctionData(r), value: 0n }]);
  return { ...t, write, issueOrder: (id: string) => { env.write = write; return t.issue.useIssue(id).issue(CUSTOMER, 50_000_000n); } };
}
async function until<T>(p: Promise<T>): Promise<T> {
  let over = false;
  p.then(() => (over = true), () => (over = true));
  while (!over) await vi.advanceTimersByTimeAsync(250);
  return p;
}
const said = (p: Promise<unknown>) => p.then((x) => `ok ${x}`, (e: Error) => e.message);
function locks() {
  const tail = new Map<string, Promise<unknown>>();
  vi.stubGlobal("navigator", { locks: { request: (n: string, _o: object, f: () => Promise<unknown>) => {
    const r = (tail.get(n) ?? Promise.resolve()).then(f);
    tail.set(n, r.catch(() => {}));
    return r;
  } } });
}
beforeEach(() => { vi.useFakeTimers(); w = network(); browserStore(); account = fakeAccount(w); locks(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("one order tapped again before the first was signed (left the page and came back): paid once", async () => {
  const a = await tab();
  const first = a.issueOrder("o1");
  const second = a.issueOrder("o1"); // the row was mounted anew: nothing signed or remembered yet
  await until(Promise.allSettled([first, second]));
  expect(w.ran).toHaveLength(1);
});
it("the same order in two tabs, the second while the first shows the fingerprint prompt: paid once", async () => {
  const a = await tab();
  let sign!: () => void;
  const prompt = new Promise<void>((r) => (sign = r));
  account.signUserOperation = vi.fn(async () => "0x1234").mockImplementationOnce(async () => (await prompt, "0x1234"));
  const first = a.issueOrder("o1");
  await vi.waitFor(() => expect(account.signUserOperation).toHaveBeenCalledTimes(1)); // the prompt is up, nothing is sent
  expect(w.received).toHaveLength(0);
  const b = await tab();
  const second = b.issueOrder("o1");
  await vi.advanceTimersByTimeAsync(3_000);
  sign();
  await until(Promise.allSettled([first, second]));
  expect(w.ran).toHaveLength(1);
});
it("a stuck self-paid one runs while its replacement is being signed, and another tab's notice files it: paid once", async () => {
  Object.assign(w, { coin: 1n, tank: false, quick: false });
  const a = await tab();
  const first = said(a.send.sendFromAccount(account, ALI as never));
  for (let t = 0; t < 12 * MINUTE; t += 20_000) { w.later(20n); await vi.advanceTimersByTimeAsync(20_000); }
  expect(await until(first)).toMatch(/could not confirm/);
  w.tank = true;
  const b = await tab();
  const real = account.getNonce;
  // it is included after finish() saw it open; tab b polls every 5 seconds
  account.getNonce = vi.fn(real).mockImplementationOnce(async () => {
    w.include(); w.quick = true;
    expect(await b.notice.askEarlier(ME)).toBe("done");
    return w.nonce;
  });
  await until(said(a.send.sendFromAccount(account, ALI as never)));
  expect(w.ran).toHaveLength(1);
});
it("the phone's clock is corrected by more than a day minutes after an unknown end: not paid again", async () => {
  w.forgetful = true;
  const a = await tab();
  const first = said(a.send.sendFromAccount(account, ALI as never));
  await until(first);
  w.later(60n);
  vi.setSystemTime(Date.now() + 25 * 60 * MINUTE); // the chain moved one minute
  await until(said(a.send.sendFromAccount(account, ALI as never)));
  expect(w.ran).toHaveLength(1);
});
it.each([1, 20, 26, 29])("%i hours after a closed page, a NEW equal payment: the person is told of the old one, and the next tap pays", async (hours) => {
  w.quick = false;
  const a = await tab();
  void a.send.sendFromAccount(account, ALI as never).catch(() => {});
  await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
  w.include(); w.quick = true;
  w.later(BigInt(hours) * 3600n);
  vi.setSystemTime(Date.now() + hours * 60 * MINUTE);
  const b = await tab();
  const pay = () => until(said(b.send.sendFromAccount(account, ALI as never)));
  expect(await pay()).toBe(b.words.sponsorMessage("earlier"));
  expect(w.ran).toHaveLength(1);
  expect(await pay()).toBe(`ok ${w.ran[1]?.tx}`);
  expect(w.ran).toHaveLength(2);
});
it("an order is on its way; an equal payment at the counter is another one: both made", async () => {
  w.quick = false;
  const a = await tab();
  const order = a.issueOrder("o1");
  await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
  const { reservePoolAbi } = await import("@dovizir/sdk");
  const counter = a.write({ address: POOL, abi: reservePoolAbi, functionName: "issue", args: [CUSTOMER, 50_000_000n] });
  await vi.advanceTimersByTimeAsync(1_000);
  w.quick = true; w.include();
  const [x, y] = await until(Promise.all([order, counter]));
  expect(x).not.toBe(y);
  expect(w.ran).toHaveLength(2);
});
it("one whose end is unknown does not hold up another payment", async () => {
  const a = await tab();
  w.forgetful = true;
  await until(said(a.send.sendFromAccount(account, ALI as never)));
  w.forgetful = false;
  w.ran.splice(0); // its event is not on this node; new ones are
  const t = Date.now();
  let over = false;
  void a.send.sendFromAccount(account, [{ to: POOL, data: "0x01" }] as never).then(() => (over = true));
  while (!over) await vi.advanceTimersByTimeAsync(5); // small steps: a busy computer must not count as waiting
  expect(Date.now() - t).toBeLessThan(30_000); // it was 100 seconds
});
it("an expired one, its number used by another phone days later: settled, without endless log reads", async () => {
  w.quick = false;
  const a = await tab();
  void a.send.sendFromAccount(account, ALI as never).catch(() => {});
  await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
  w.later(5n * 86_400n); // never ran
  w.nonce = 5n;
  w.ran.push({ hash: `0x${"9".repeat(64)}`, nonce: 4n, fee: 1n, tip: 1n, callData: "0x", end: null, success: true, block: w.block, tx: `0x${"8".repeat(64)}` });
  w.later(2n * 86_400n);
  vi.setSystemTime(Date.now() + 7 * 24 * 60 * MINUTE);
  const b = await tab();
  const real = globalThis.fetch; let logs = 0;
  vi.stubGlobal("fetch", (u: string, i: { body: string }) => { if (i.body.includes("eth_getLogs")) logs++; return real(u, i as never); });
  const seen = []; for (let i = 0; i < 3; i++) seen.push(await b.notice.askEarlier(ME));
  expect(seen[0]).toBe("ended");
  expect(logs).toBeLessThan(5);
});
it("first operation of a new account: the remembered hash is the bundler's", async () => {
  account.getFactoryArgs = async () => ({ factory: POOL, factoryData: "0x1234" });
  account.isDeployed = vi.fn(async () => true).mockResolvedValueOnce(false);
  w.lose = 1;
  const a = await tab();
  expect(await until(a.send.sendFromAccount(account, ALI as never))).toBe(w.ran[0].tx);
  expect(w.received).toHaveLength(1);
});
it("finish() says null for a self-paid one that can still run", async () => {
  Object.assign(w, { coin: 1n, tank: false, quick: false });
  const a = await tab();
  void a.send.sendFromAccount(account, ALI as never).catch(() => {});
  await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
  const b = await tab();
  const r = b.send.finish(ME, b.ops.pendingOps(ME)[0]);
  for (let t = 0; t < 12 * MINUTE; t += 20_000) { w.later(20n); await vi.advanceTimersByTimeAsync(20_000); }
  expect(await until(r)).toBeNull();
  expect(w.waiting).toHaveLength(1); // still in the bundler
});
it.each([5, 3 * 24 * 60])("paid while the phone's clock was %i minutes ahead, then the clock is corrected: a NEW equal payment is made", async (ahead) => {
  const a = await tab();
  const real = Date.now();
  vi.setSystemTime(real + ahead * MINUTE);
  await until(a.send.sendFromAccount(account, ALI as never));
  expect(w.ran).toHaveLength(1);
  vi.setSystemTime(real + MINUTE); // corrected
  const b = await tab();
  for (let i = 0; i < 3; i++) await until(b.send.sendFromAccount(account, ALI as never));
  expect(w.ran).toHaveLength(4);
});
it("an expired one, its number used by another phone, on a node that keeps no old state: still settled", async () => {
  w.quick = false;
  const a = await tab();
  void a.send.sendFromAccount(account, ALI as never).catch(() => {});
  await vi.waitFor(() => expect(w.waiting).toHaveLength(1));
  w.later(3_000n);
  w.nonce = 5n;
  w.ran.push({ hash: `0x${"9".repeat(64)}`, nonce: 4n, fee: 1n, tip: 1n, callData: "0x", end: null, success: true, block: w.block, tx: `0x${"8".repeat(64)}` });
  w.later(3_000n);
  vi.setSystemTime(Date.now() + 100 * MINUTE);
  const b = await tab();
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (u: string, i: { body: string }) => {
    const q = JSON.parse(i.body);
    const at = q.params?.[1];
    if (q.method === "eth_call" && typeof at === "string" && at.startsWith("0x") && BigInt(at) + 128n < w.block)
      return { ok: true, status: 200, statusText: "", headers: new Headers({ "content-type": "application/json" }), json: async () => ({ jsonrpc: "2.0", id: q.id, error: { code: -32000, message: "missing trie node" } }) };
    return real(u, i as never);
  });
  expect(await b.notice.askEarlier(ME)).toBe("ended");
  w.quick = true;
  expect(await until(said(b.send.sendFromAccount(account, ALI as never)))).toMatch(/^ok/);
});
