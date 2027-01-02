/**
 * The one way a smart account sends: a UserOperation through the bundler,
 * sponsored by DovizirPaymaster when it accepts (the sarraf's tank pays), else
 * self-paid if the account holds gas. Used by the wagmi connector (one call) and by account recovery
 * (atomic batches, and accounts signed by a recovery key).
 *
 * No payment twice: every operation of an account uses the same nonce sequence,
 * so one sent again can only replace the one before it, and a sponsored one
 * ends after five minutes. They go out one after the other. What was signed is
 * remembered on this device (pending.ts) until its end is known, and settled
 * before anything else is sent.
 */
import { createPublicClient, http, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { createBundlerClient, entryPoint06Address, type SmartAccount } from "viem/account-abstraction";
import {
  getAddresses,
  getChain,
  getRpcUrl,
  OP_NONCE_KEY,
  readPaymasterCaps,
  sendFuelUserOperation,
  sendSelfPaidUserOperation,
  sendSponsoredUserOperation,
  type SignedOperation,
  SponsorshipError,
  tankAbi,
  type PaymasterCaps,
} from "@dovizir/sdk";
import { topUpMinimum } from "@/lib/tank/price";
import { conflicts, endOf, mined, NeverRan, unanswered, WAIT_MS, type End, type Mined } from "./mined";
import { doneOf, doneSince, dropOps, handOver, keepDone, keepOp, nameOf, nameOfAction, pendingOps, REPLACE_MS, replaceable, tooOld, type Name, type PendingOp } from "./pending";
import { sponsorMessage, wentBefore } from "./sponsor-message";
// @ts-expect-error — plain-JS config module, tested standalone (aa-config.test.mjs)
import { resolveAaConfig } from "./aa-config.mjs";
import { getSmartAccount, peekCredential } from "./passkey";

export type Call = { to: Address; data?: Hex; value?: bigint };

export function aaConfig() {
  return resolveAaConfig({
    NEXT_PUBLIC_BUNDLER_URL: process.env.NEXT_PUBLIC_BUNDLER_URL,
    NEXT_PUBLIC_PAYMASTER_URL: process.env.NEXT_PUBLIC_PAYMASTER_URL,
  }) as { enabled: boolean; bundlerUrls: string[]; paymasterUrl?: string };
}

const client = () => createPublicClient({ chain: getChain(), transport: http(getRpcUrl()) });

/** The deployed paymaster's caps (immutables; chain-specific), read once. */
let capsP: Promise<PaymasterCaps> | undefined;
const caps = (pub: ReturnType<typeof client>, paymaster: Address) =>
  (capsP ??= readPaymasterCaps(pub, paymaster).catch((e) => { capsP = undefined; throw e; }));
const paymasterAddress = () => (process.env.NEXT_PUBLIC_PAYMASTER_ADDRESS || undefined) as Address | undefined;

type Pub = ReturnType<typeof client>;
type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

/** The chain's fees (2x base + a small tip), at least `floor`; sponsor.ts clamps them to the caps. */
const chainFees = (pub: Pub, floor?: Fees) => async (): Promise<Fees> => {
  const block = await pub.getBlock();
  const tip = 1_000_000n; // 0.001 gwei
  const max = (a: bigint, b = 0n) => (a > b ? a : b);
  return {
    maxFeePerGas: max((block.baseFeePerGas ?? 0n) * 2n + tip, floor?.maxFeePerGas),
    maxPriorityFeePerGas: max(tip, floor?.maxPriorityFeePerGas),
  };
};

/** The last send of each account: the next one needs its nonce. */
const last = new Map<Address, Promise<unknown>>();

/** Another tab waits at most this long for its turn: one that the phone has put
 *  to sleep must not hold it for ever. The nonce still lets only one run. */
const TURN_MS = WAIT_MS + 60_000;

/** One send of an account at a time, in this page and (where the browser can) in all its tabs. */
function inTurn<T>(address: Address, send: () => Promise<T>): Promise<T> {
  const sending = (last.get(address) ?? Promise.resolve()).then(() => acrossTabs(address, send));
  last.set(address, sending.catch(() => {}));
  return sending;
}

async function acrossTabs<T>(address: Address, send: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return send();
  let mine = false;
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), TURN_MS);
  try {
    return (await locks.request(`dovizir.send.${getChain().id}.${address}`.toLowerCase(), { signal: giveUp.signal }, () => {
      mine = true;
      clearTimeout(timer);
      return send();
    })) as T;
  } catch (e) {
    if (mine) throw e;
    return send(); // no turn to be had: go without
  } finally {
    clearTimeout(timer);
  }
}

/** In this page, a send is showing its own progress. */
const sendingHere = new Map<Address, number>();
export const isSendingHere = (address: Address) => (sendingHere.get(address) ?? 0) > 0;

/**
 * Sends `calls` as ONE operation and returns the settlement transaction hash.
 * If the same payment (pending.ts) was signed earlier and its end is not known
 * yet, that one is waited for and its transaction returned: it is not sent again.
 */
export function sendFromAccount(account: SmartAccount, calls: Call[], action?: string): Promise<Hex> {
  return afterEarlier(account, action ? { what: nameOfAction(action) } : nameOf(calls), (ctx) => sendNow(account, calls, ctx));
}

/** The same had gone through before it was asked for: nothing was sent now. */
class WentBefore extends Error {
  constructor(readonly tx: Hex) {
    super(sponsorMessage("earlier"));
  }
}

interface Turn {
  name: Name;
  /** To take the place of an earlier one that has no end time. */
  floor?: Fees;
  /** The number of an earlier copy of this very payment that could still run when our turn came. */
  replaces?: bigint;
}

function afterEarlier(account: SmartAccount, name: Name, send: (turn: Turn) => Promise<Hex>, earlierDone: (tx: Hex) => Promise<Hex> = async (tx) => tx): Promise<Hex> {
  const me = account.address;
  const asked = Date.now();
  const before = pendingOps(me).filter((op) => op.what === name.what && !op.refused).map((op) => op.hash);
  sendingHere.set(me, (sendingHere.get(me) ?? 0) + 1);
  return inTurn(me, async () => {
    const done = (): Hex | undefined => {
      // Asked for twice, before the first one was signed: that one is meant.
      const it = doneSince(me, name.what, asked);
      if (it) return it;
      // Signed before we were asked, and somebody else has seen its end meanwhile.
      const old = doneOf(me, before);
      if (old && !name.action) throw new WentBefore(old);
      return old;
    };
    let tx = done();
    if (tx) return earlierDone(tx);
    let unsure = false;
    let replaces: bigint | undefined;
    for (const op of pendingOps(me)) {
      const same = op.what === name.what && !op.refused;
      try {
        // An order is paid once. Anything else may be wanted again: say that the one before is done.
        tx = (await finish(me, op, same ? { again: !name.action } : { other: true })) ?? undefined;
      } catch (e) {
        if (wentBefore(e)) throw e;
        // This very payment may have gone through. Another one only keeps its nonce.
        unsure ||= same;
        continue;
      }
      if (!same) continue;
      if (tx) return earlierDone(tx);
      if (pendingOps(me).some((x) => x.hash === op.hash)) replaces = op.nonce;
    }
    // Another tab may have settled it while we looked.
    if ((tx = done())) return earlierDone(tx);
    if (unsure) throw new Error(sponsorMessage("unconfirmed"));
    return send({ name, floor: floorOf(pendingOps(me)), replaces });
  }).finally(() => void sendingHere.set(me, sendingHere.get(me)! - 1));
}

/**
 * Operations that may still be waiting in the bundler with our next nonce: one
 * without an end time, or another device's. Ours takes their place, and the
 * bundler asks for 10% more of both fees. Nobody can run next to the other.
 */
function floorOf(ops: PendingOp[]): Fees | undefined {
  let fee = 0n;
  let tip = 0n;
  for (const op of ops) {
    // Another device's most likely has an end time: let it have its chance first. Its fees are not known here.
    if (op.refused && !replaceable(op)) continue;
    const percent = op.refused ? 200n : 112n;
    const more = (x: bigint) => (x * percent) / 100n + 1n;
    if (more(op.fee) > fee) fee = more(op.fee);
    if (more(op.tip) > tip) tip = more(op.tip);
  }
  return fee ? { maxFeePerGas: fee, maxPriorityFeePerGas: tip } : undefined;
}

const bundlerFor = (pub: Pub) => createBundlerClient({ client: pub, transport: http(aaConfig().bundlerUrls[0]) });

export type Earlier = "waiting" | "unknown" | "done" | "ended";

/** How an earlier operation stands now, without waiting; filed once its end is certain. */
export async function lookAt(me: Address, op: PendingOp): Promise<Earlier> {
  const e = await endOf(client(), entryPoint06Address, me, op).catch(() => undefined);
  if (e?.end === "ran") return file(me, op, e) ? "done" : "ended";
  if (e?.end === "never") return file(me, op, e), "ended";
  // Without an end time it may wait for ever: after a while, sending it again is the way out.
  return e?.end === "unknown" || replaceable(op) ? "unknown" : "waiting";
}

/** An end that is certain: nothing is left to remember. Its transaction, if it went through. */
function file(me: Address, op: PendingOp, e: End): Hex | null {
  if (e.end !== "ran") {
    dropOps(me, (x) => x.hash === op.hash);
    return null;
  }
  // The page that started it finds its transaction, and nothing else with its nonce can run.
  // Only the first to see it hands it over: the page may already have done with it.
  if (e.success && pendingOps(me).some((x) => x.hash === op.hash)) {
    handOver(op, e.tx);
    keepDone(me, op, e.tx);
  }
  dropOps(me, (x) => x.nonce === op.nonce);
  return e.success ? e.tx : null;
}

/**
 * Waits for the end of an earlier operation. Its transaction if it went
 * through; null if the same payment may be sent again: it never ran and never
 * will, it was undone, or it has no end time and the next operation takes its
 * place (then it is still remembered). Throws `unconfirmed` while nobody can say.
 * `again`: the same may be wanted twice. One that had gone through before we
 * looked is then not the answer: throws `earlier`, and the next tap sends.
 * `other`: a different payment is waiting. Once the number is used, how this one
 * ended does not matter to it, so it does not wait for that.
 */
export async function finish(me: Address, op: PendingOp, o: { again?: boolean; other?: boolean } = {}): Promise<Hex | null> {
  const pub = client();
  const end = () => endOf(pub, entryPoint06Address, me, op);
  const now = () => end().catch((): End => ({ end: "unknown" }));
  // Never taken itself: it only stands for one that is not ours to follow, until that nonce is used.
  if (op.refused) return (await end().catch((): End => ({ end: "open" }))).end === "open" ? null : file(me, op, { end: "never" });
  const first = await end().catch(() => undefined);
  let e: End = first ?? { end: "unknown" };
  if (o.again && e.end === "ran" && file(me, op, e)) throw new WentBefore(e.tx);
  const left = op.validUntil === undefined ? Math.min(op.at + REPLACE_MS - Date.now(), WAIT_MS) : WAIT_MS;
  if (left > 0 && !(o.other && first?.end === "unknown") && (e.end === "open" || e.end === "unknown")) {
    e = await mined(bundlerFor(pub), op.hash, { end, waitMs: left }).then(
      (m): End => ({ end: "ran", success: m.success, tx: m.receipt.transactionHash, block: m.receipt.blockNumber }),
      (x) => (x instanceof NeverRan ? ({ end: "never" } as const) : now()),
    );
  }
  if (e.end === "ran" || e.end === "never") return file(me, op, e);
  if (e.end === "open" && op.validUntil === undefined) return null;
  const time = await pub.getBlock().then((b) => b.timestamp, () => null);
  if (time !== null && tooOld(op, time)) return file(me, op, { end: "never" });
  throw new Error(sponsorMessage("unconfirmed"));
}

async function sendNow(account: SmartAccount, calls: Call[], turn: Turn): Promise<Hex> {
  const aa = aaConfig();
  const pub = client();
  // v1: DovizirPaymaster — an on-chain policy, no signing service.
  const paymaster = paymasterAddress();
  const fees = chainFees(pub, turn.floor);
  // First endpoint of the fallback list; rotation on failure arrives with
  // the multi-endpoint transport.
  const transport = http(aa.bundlerUrls[0]);
  const b = paymaster
    ? createBundlerClient({ account, client: pub, transport })
    : createBundlerClient({ client: pub, transport, paymaster: aa.paymasterUrl ? true : undefined });
  /** Self-paid: it has no end time, so only the next operation, with the same nonce, ends it. */
  const selfPaid = (extra?: Fees) =>
    submitted(pub, b, account, turn, (onSigned) => sendSelfPaidUserOperation({ bundler: b, account, calls, fees: extra, onSigned }));
  if (!paymaster) return selfPaid(turn.floor && (await fees()));
  const paymasterCaps = await caps(pub, paymaster);
  try {
    return await submitted(pub, b, account, turn, (onSigned) =>
      sendSponsoredUserOperation({ bundler: b, account, calls, paymaster, fees, caps: paymasterCaps, onSigned }));
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    // Not sponsorable (e.g. the sarraf's tank is empty): self-pay ONLY if
    // the account holds gas; otherwise say why, in the reader's language.
    const why = String((e.cause as Error)?.message ?? e.cause);
    const refused = e.cause instanceof SponsorshipError || /AA3\d|Paymaster:/.test(why);
    if (!refused || (await pub.getBalance({ address: account.address })) === 0n) {
      if (/tank empty/.test(why)) throw new Error(sponsorMessage("tankEmpty"));
      throw e.cause;
    }
  }
  return selfPaid(await fees());
}

/** The bundler did not take it, or it never came to be sent. `cause` says why. */
class Refused extends Error {}

/** Signs, remembers, sends and waits for one operation. */
async function submitted(
  pub: Pub, b: any, account: SmartAccount, { name, replaces }: Turn, send: (onSigned: (op: SignedOperation) => void) => Promise<Hex>,
): Promise<Hex> {
  const me = account.address;
  let op: PendingOp | undefined;
  const { number: block, timestamp: time } = await pub.getBlock();
  try {
    await send((s) => {
      // An earlier copy without an end time was still waiting a moment ago. Its number is used now: it may have run.
      if (replaces !== undefined && s.nonce > replaces) throw new Error(sponsorMessage("unconfirmed"));
      op = { hash: s.hash, nonce: s.nonce, validUntil: s.validUntil, block, time, at: Date.now(), ...name, fee: s.maxFeePerGas, tip: s.maxPriorityFeePerGas };
      keepOp(me, op);
    });
  } catch (e) {
    if (!op) throw new Refused("", { cause: e });
    const mine = op;
    if (conflicts(e)) {
      // Another one waits there with this nonce. If it is ours it is remembered too; if not, this
      // one stands for it, so that one day the next takes its place (floorOf).
      dropOps(me, (x) => x.hash === mine.hash);
      const others = pendingOps(me).filter((x) => x.nonce === mine.nonce);
      if (!others.length) keepOp(me, { ...mine, validUntil: undefined, refused: true });
      throw new Error(sponsorMessage("unconfirmed"));
    }
    if (!unanswered(e)) {
      dropOps(me, (x) => x.hash === mine.hash);
      throw new Refused("", { cause: e });
    }
    // The answer was lost: the bundler may have it, so find out.
  }
  return settle(pub, b, account, op!);
}

/** Waits for the op, then until our RPC shows its effects. */
async function settle(pub: Pub, b: any, account: SmartAccount, op: PendingOp): Promise<Hex> {
  const me = account.address;
  const end = () => endOf(pub, entryPoint06Address, me, op);
  let receipt: Mined;
  try {
    receipt = await mined(b, op.hash, { end });
  } catch (e) {
    if (!(e instanceof NeverRan)) throw e;
    file(me, op, { end: "never" });
    // The one whose place it was to take may have run after all. The same payment, then it is done.
    for (const other of pendingOps(me).filter((x) => x.nonce === op.nonce && x.what === op.what)) {
      const tx = await finish(me, other);
      if (tx) return tx;
    }
    throw e;
  }
  file(me, op, { end: "ran", success: receipt.success, tx: receipt.receipt.transactionHash, block: receipt.receipt.blockNumber });
  if (!receipt.success) throw new Error("operation reverted");
  /*
   * Wait (bounded) until OUR RPC also sees the account deployed. Public RPCs
   * (Celo's forno) load-balance over replicas that can lag a block: the next op
   * would otherwise be built with initCode again and fail AA10 "sender already
   * constructed". viem caches isDeployed once true. Then one block past the op,
   * so reads (allowances, balances) and the next simulation see its effects.
   */
  const nap = () => new Promise((r) => setTimeout(r, 500));
  // It is done by now: a failed read here must not make it look undone.
  for (let i = 0; i < 30 && !(await account.isDeployed().catch(() => false)); i++) await nap();
  for (let i = 0; i < 30 && (await pub.getBlockNumber({ cacheTime: 0 }).catch(() => 0n)) <= receipt.receipt.blockNumber; i++) await nap();
  // The next operation reads its nonce from the same RPC.
  for (let i = 0; i < 30 && (await account.getNonce({ key: OP_NONCE_KEY }).catch(() => 0n)) <= op.nonce; i++) await nap();
  return receipt.receipt.transactionHash;
}

/** This device's own smart account sends an atomic batch. */
export async function sendBatch(calls: Call[], action?: string): Promise<Hex> {
  const cred = peekCredential();
  if (!cred || !aaConfig().enabled) throw new Error("passkeys-required");
  return sendFromAccount((await getSmartAccount(cred)) as unknown as SmartAccount, calls, action);
}

/**
 * Fill this device's own tank from its USDT (the paymaster swaps it for the
 * network's coin). Works with an empty tank and no coin; the phone asks twice.
 * Throws "top-up-failed" when the swap did not go through (USDT returned), and
 * BAD_PRICE (price.ts) before anything is signed when the swap offers too little.
 */
export async function sendFuel(usdtAmount: bigint): Promise<Hex> {
  const cred = peekCredential();
  const paymaster = paymasterAddress();
  const aa = aaConfig();
  if (!cred || !aa.enabled || !paymaster) throw new Error("passkeys-required");
  const account = (await getSmartAccount(cred)) as unknown as SmartAccount;
  return afterEarlier(
    account,
    { what: nameOfAction(`fuel.${usdtAmount}`) },
    (turn) => sendFuelNow(account, paymaster, aa.bundlerUrls[0], usdtAmount, turn),
    (tx) => swapped(client(), paymaster, account.address, tx),
  ).catch(async (e) => {
    // The one before went through; its exchange may still have failed, and that is what to say then.
    if (e instanceof WentBefore) await swapped(client(), paymaster, account.address, e.tx);
    throw e;
  });
}

const fuelEvents = parseAbi([
  "event FuelAdded(address indexed sarraf, uint256 usdtAmount, uint256 celoAmount)",
  "event FuelFailed(address indexed sarraf, uint256 usdtKept)",
]);

/** The transaction went through; did the exchange in it? Its own events say so. */
async function swapped(pub: Pub, paymaster: Address, me: Address, tx: Hex): Promise<Hex> {
  const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 30_000 }).catch(() => null);
  // It may well have worked: never "it did not go through".
  if (!r) throw new Error(sponsorMessage("unconfirmed"));
  const mine = parseEventLogs({ abi: fuelEvents, logs: r.logs }).filter((l) => l.address.toLowerCase() === paymaster.toLowerCase() && l.args.sarraf.toLowerCase() === me.toLowerCase());
  if (!mine.some((l) => l.eventName === "FuelAdded")) throw new Error("top-up-failed");
  return tx;
}

/** How long a top-up can run: it asks for two signatures, and the wait for it (mined.ts) is as long. */
const FUEL_LIFETIME_S = 600n;

async function sendFuelNow(account: SmartAccount, paymaster: Address, bundlerUrl: string, usdtAmount: bigint, turn: Turn): Promise<Hex> {
  const pub = client();
  const b = createBundlerClient({ account, client: pub, transport: http(bundlerUrl) });
  const erc20 = parseAbi(["function name() view returns (string)"]);
  const token = getAddresses().usdt as Address;
  const [swap, tokenName, block] = await Promise.all([
    pub.readContract({ address: paymaster, abi: tankAbi, functionName: "topUpSwap" }),
    pub.readContract({ address: token, abi: erc20, functionName: "name" }),
    pub.getBlock(),
  ]);
  const minCeloOut = await topUpMinimum(pub, swap, usdtAmount);
  const paymasterCaps = await caps(pub, paymaster);
  const tx = await submitted(pub, b, account, turn, (onSigned) =>
    sendFuelUserOperation({
      bundler: b,
      account,
      paymaster,
      token,
      tokenName,
      chainId: getChain().id,
      usdtAmount,
      minCeloOut,
      validBefore: block.timestamp + FUEL_LIFETIME_S,
      fees: chainFees(pub, turn.floor),
      caps: paymasterCaps,
      onSigned,
    }),
  ).catch((e) => {
    throw e instanceof Refused ? e.cause : e;
  });
  return swapped(pub, paymaster, account.address, tx);
}
