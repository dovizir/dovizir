/**
 * What the payer's phone needs to sign with NO network:
 *  - its account address, owner index and creation owners — derived from the
 *    locally stored passkey credential (passkey.ts), never fetched;
 *  - a last-known balance per tranche (snapshotted whenever online), minus
 *    the notes it signed that it has not seen settle;
 *  - whether the account has opted in to the relay (cached).
 */
import { encodeAbiParameters, type Hex } from "viem";
import { getCbFactoryAddress, CB_FACTORY_V11_INIT_CODE_HASH, isDevChain } from "@dovizir/sdk";
import { peekCredential, peekLinkedAccount, type StoredCredential } from "@/lib/embedded/passkey";
import { peekEmbeddedAddress } from "@/lib/embedded/account";
import { predictCbAccount } from "./verify";
import type { OutboxItem } from "./store";

export type OfflineSigner =
  | {
      kind: "passkey";
      address: Hex;
      credential: StoredCredential;
      publicKey: Hex;
      ownerIndex: number;
      /** ERC-6492 creation owners (absent for a linked/second device). */
      initOwners?: Hex[];
    }
  | { kind: "eoa"; address: Hex };

const xy = (pk: Hex) => `0x${pk.replace(/^0x/, "").slice(-128)}` as Hex;

/** Mirrors passkey.ts getSmartAccount, without the RPC. */
export function offlineSigner(): OfflineSigner | null {
  const cred = peekCredential();
  if (cred) {
    const publicKey = xy(cred.publicKey);
    const linked = peekLinkedAccount();
    if (linked && linked.credentialId === cred.id) {
      return { kind: "passkey", address: linked.address, credential: cred, publicKey, ownerIndex: linked.ownerIndex };
    }
    const module = process.env.NEXT_PUBLIC_RECOVERY_MODULE_ADDRESS;
    const owners: Hex[] = [publicKey];
    if (module && /^0x[0-9a-fA-F]{40}$/.test(module)) owners.push(encodeAbiParameters([{ type: "address" }], [module as Hex]));
    const address = predictCbAccount(getCbFactoryAddress(), CB_FACTORY_V11_INIT_CODE_HASH, owners, 0n);
    return { kind: "passkey", address, credential: cred, publicKey, ownerIndex: 0, initOwners: owners };
  }
  const eoa = isDevChain() ? peekEmbeddedAddress() : null;
  return eoa ? { kind: "eoa", address: eoa } : null;
}

// --------------------------------------------------------- balance snapshot

const SNAP = "dovizir.courier.snapshot";
const OPTIN = "dovizir.courier.optin";

export interface BalanceSnapshot {
  account: Hex;
  at: number; // ms
  tranches: { id: string; balance: string }[];
}

const ls = () => (typeof window !== "undefined" ? window.localStorage : null);

export function saveSnapshot(s: BalanceSnapshot) {
  ls()?.setItem(SNAP, JSON.stringify(s));
}

export function loadSnapshot(account: Hex | undefined): BalanceSnapshot | null {
  try {
    const s = JSON.parse(ls()?.getItem(SNAP) ?? "null") as BalanceSnapshot | null;
    return s && account && s.account.toLowerCase() === account.toLowerCase() ? s : null;
  } catch {
    return null;
  }
}

export function setOptedIn(account: Hex, on: boolean) {
  ls()?.setItem(OPTIN, JSON.stringify({ account: account.toLowerCase(), on }));
}

export function isOptedInCached(account: Hex | undefined): boolean {
  try {
    const v = JSON.parse(ls()?.getItem(OPTIN) ?? "null") as { account: string; on: boolean } | null;
    return !!v && !!account && v.account === account.toLowerCase() && v.on;
  } catch {
    return false;
  }
}

/**
 * Per-tranche spendable offline: snapshot minus every note this phone signed
 * that it has not seen settle, cancel or expire. Errs on the safe side (a
 * note that settled since the last sync is subtracted twice until the next
 * sync), so the payer's own app never lets an honest user double-spend.
 */
export function availableByTranche(snap: BalanceSnapshot | null, outbox: OutboxItem[], now = Date.now()) {
  const out = new Map<string, bigint>();
  if (!snap) return out;
  for (const t of snap.tranches) out.set(t.id, BigInt(t.balance));
  for (const o of outbox) {
    if (o.status !== "pending" || o.validBefore * 1000 <= now) continue;
    out.set(o.id, (out.get(o.id) ?? 0n) - BigInt(o.amount));
  }
  return out;
}

/** The tranche to pay from: the largest single one covering `amount`. */
export function pickTranche(avail: Map<string, bigint>, amount: bigint): bigint | null {
  let best: [string, bigint] | null = null;
  for (const [id, b] of avail) if (b >= amount && (!best || b > best[1])) best = [id, b];
  return best ? BigInt(best[0]) : null;
}

export function totalAvailable(avail: Map<string, bigint>): bigint {
  let t = 0n;
  for (const b of avail.values()) if (b > 0n) t += b;
  return t;
}
