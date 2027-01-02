/**
 * What an account has signed and not yet seen the end of, kept on this device
 * from the moment of signing, BEFORE it is sent: whatever happens next (the
 * answer is lost, the page is closed, another tab opens), the same payment is
 * not sent a second time as if nothing had happened. send.ts settles what is
 * kept here before it sends anything, and takes it out once its end is certain.
 *
 * Kept: hashes, numbers, and the name of the order or quote it was for. No key,
 * no recovery words, no amount and no recipient.
 */
import { encodeFunctionData, encodeAbiParameters, keccak256, stringToHex, type Abi, type Address, type Hex } from "viem";
import { getChainId } from "@dovizir/sdk";
import { FORGOTTEN_MS, rememberedSent, rememberSent } from "@/lib/v1d/sent";

export interface PendingOp {
  hash: Hex;
  nonce: bigint;
  /** The last second in which it may run; without one it can run until its nonce is used. */
  validUntil?: bigint;
  /** The chain's block when it was made: it cannot have run before. */
  block: bigint;
  /** Unix milliseconds on this device. */
  at: number;
  /** Which payment it is: the same one again has the same name. */
  what: Hex;
  /** sent.ts: where the page that started it looks for its transaction, and what it needs besides. */
  action?: string;
  note?: string;
  fee: bigint;
  tip: bigint;
  /** The bundler did not take it: ANOTHER operation with its nonce, unknown here, is waiting there. */
  refused?: boolean;
}

const key = (account: Address) => `dovizir.ops.${getChainId()}.${account}`.toLowerCase();

/** What the browser would not store (private mode, full): good until the page is closed. */
const unstored = new Map<string, PendingOp[]>();

const NUMBERS = ["nonce", "validUntil", "block", "fee", "tip"] as const;
const isHash = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-f]{64}$/i.test(x);

function parse(x: Record<string, unknown>): PendingOp | null {
  try {
    if (!isHash(x.hash) || !isHash(x.what) || !Number.isFinite(x.at)) return null;
    const op = { ...x } as Record<string, unknown>;
    for (const n of NUMBERS) if (n !== "validUntil" || x[n] !== undefined) op[n] = BigInt(x[n] as string);
    return op as unknown as PendingOp;
  } catch {
    return null;
  }
}

/** Oldest first. */
export function pendingOps(account: Address): PendingOp[] {
  const k = key(account);
  const kept = unstored.get(k);
  if (kept) return kept;
  try {
    const all = JSON.parse(localStorage.getItem(k) ?? "[]") as Record<string, unknown>[];
    return Array.isArray(all) ? all.map((x) => parse(x ?? {})).filter((x): x is PendingOp => !!x) : [];
  } catch {
    return []; // as if there were none: a broken store must not stop anybody from paying
  }
}

function save(account: Address, ops: PendingOp[]): void {
  const k = key(account);
  unstored.delete(k);
  try {
    if (ops.length) localStorage.setItem(k, JSON.stringify(ops, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    else localStorage.removeItem(k);
  } catch {
    unstored.set(k, ops);
  }
}

export const keepOp = (account: Address, op: PendingOp) => save(account, [...pendingOps(account).filter((x) => x.hash !== op.hash), op]);
export const dropOps = (account: Address, gone: (op: PendingOp) => boolean) => {
  const ops = pendingOps(account);
  if (ops.some(gone)) save(account, ops.filter((x) => !gone(x)));
};

/** (A clock that was set back since must not hold anything for ever either.)
 *  After a day nobody waits any more for the end of one that the chain will not tell. */
export const tooOld = (op: PendingOp, now = Date.now()) => Math.abs(now - op.at) > FORGOTTEN_MS;

/** Waiting for ten minutes without an end time: it may wait for ever, so the next one may take its place (send.ts). */
export const REPLACE_MS = 10 * 60_000;
export const replaceable = (op: PendingOp, now = Date.now()) => op.validUntil === undefined && Math.abs(now - op.at) >= REPLACE_MS;

/** It went through: the page that started it, or the next one like it, finds the transaction. */
export function handOver(op: PendingOp, tx: Hex): void {
  if (op.action && rememberedSent(op.action)?.hash !== tx) rememberSent(op.action, { hash: tx, at: op.at, ...(op.note ? { note: op.note } : {}) });
}

// ------------------------------------------------------------------- names

export interface Name {
  what: Hex;
  action?: string;
  note?: string;
}
export const nameOfAction = (action: string): Hex => keccak256(stringToHex(action));

type Call = { to: Address; data?: Hex; value?: bigint };
const callKey = (to: Address, data: Hex) => `${to}:${data}`.toLowerCase();
const named = new Map<string, Name>();

/** A payment nobody named is told apart by what it does. */
export function nameOf(calls: readonly Call[]): Name {
  const own = calls.length === 1 ? named.get(callKey(calls[0].to, calls[0].data ?? "0x")) : undefined;
  return own ?? {
    what: keccak256(encodeAbiParameters(
      [{ type: "tuple[]", components: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }] }] as never,
      [calls.map((c) => [c.to, c.value ?? 0n, c.data ?? "0x"])] as never,
    )),
  };
}

/** The pending operation of a page's own action (sent.ts key, or any other name). */
export const pendingAction = (account: Address, action: string) => {
  const what = nameOfAction(action);
  return pendingOps(account).find((x) => x.what === what && !x.refused);
};

/**
 * Sends through the wallet (`write`) under a name: two orders with the same
 * amount and customer are two payments, and one order is one payment however
 * often it is tried. `remembered`: the action is a sent.ts key that is to
 * receive the transaction. Other wallets ignore the name.
 */
export async function sendAs<T>(
  req: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] },
  o: { action: string; note?: string; remembered?: boolean },
  write: () => Promise<T>,
): Promise<T> {
  let k: string | undefined;
  try {
    k = callKey(req.address, encodeFunctionData({ abi: req.abi, functionName: req.functionName, args: req.args } as never));
  } catch {
    /* the wallet will say what is wrong with it */
  }
  const name: Name = { what: nameOfAction(o.action), ...(o.remembered ? { action: o.action } : {}), ...(o.note ? { note: o.note } : {}) };
  if (k) named.set(k, name);
  try {
    return await write();
  } finally {
    if (k && named.get(k) === name) named.delete(k);
  }
}
