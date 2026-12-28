/**
 * IndexedDB for courier notes (idb). Two stores:
 *  - inbox:  notes this phone RECEIVED (payee). A promise until relayed.
 *  - outbox: notes this phone SIGNED (payer). Reserved against the offline
 *            balance until seen settled, cancelled or expired.
 * Notes are stored in their wire form (base64url) so what is kept is exactly
 * what was verified.
 */
import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Hex } from "viem";

/** Inbox lifecycle. Terminal: settled, expired, canceled, invalid. */
export type InboxStatus =
  | "pending" // not relayed yet (offline, or not tried)
  | "relaying"
  | "settled"
  | "doubleSpend" // payer's balance is short: retried until expiry
  | "cap" // would exceed the payee's wallet cap: retried until expiry
  | "notOptedIn"
  | "words" // the payee needs recovery words to hold this much: retried until expiry
  | "error" // transient (pause, RPC, bundler): retried
  | "expired"
  | "canceled"
  | "invalid";

export type OutboxStatus = "pending" | "settled" | "canceled" | "expired";

export interface InboxItem {
  key: string; // from:nonce
  note: string; // base64url wire form
  from: Hex;
  to: Hex;
  amount: string; // bigint as string (6 dp)
  validBefore: number;
  status: InboxStatus;
  /** false = the signer could not be tied to the payer when received (keyOnly). */
  payerProven?: boolean;
  receivedAt: number;
  updatedAt: number;
  txHash?: Hex;
}

export interface OutboxItem {
  key: string;
  note: string;
  /** The signing account (absent on notes written before v1.1-rc1). */
  from?: Hex;
  to: Hex;
  /** The @handle the payer typed, to name the note's payee on this phone. */
  toHandle?: string;
  id: string;
  amount: string;
  validBefore: number;
  status: OutboxStatus;
  createdAt: number;
  updatedAt: number;
}

interface CourierDB extends DBSchema {
  inbox: { key: string; value: InboxItem };
  outbox: { key: string; value: OutboxItem };
}

let dbp: Promise<IDBPDatabase<CourierDB>> | null = null;
function db() {
  if (typeof indexedDB === "undefined") throw new Error("IndexedDB unavailable");
  dbp ??= openDB<CourierDB>("dovizir-courier", 1, {
    upgrade(d) {
      d.createObjectStore("inbox", { keyPath: "key" });
      d.createObjectStore("outbox", { keyPath: "key" });
    },
  });
  return dbp;
}

const listeners = new Set<() => void>();
export function onCourierStoreChange(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
const changed = () => listeners.forEach((f) => f());

export const TERMINAL_INBOX: InboxStatus[] = ["settled", "expired", "canceled", "invalid"];

export async function putInbox(item: InboxItem) {
  const d = await db();
  const prev = await d.get("inbox", item.key);
  // Never downgrade a settled note back to pending (e.g. re-scanning it).
  if (prev && TERMINAL_INBOX.includes(prev.status) && !TERMINAL_INBOX.includes(item.status)) return prev;
  await d.put("inbox", prev ? { ...item, receivedAt: prev.receivedAt } : item);
  changed();
  return item;
}

export async function updateInbox(key: string, patch: Partial<InboxItem>) {
  const d = await db();
  const prev = await d.get("inbox", key);
  if (!prev) return;
  await d.put("inbox", { ...prev, ...patch, updatedAt: Date.now() });
  changed();
}

export async function listInbox(): Promise<InboxItem[]> {
  return (await (await db()).getAll("inbox")).sort((a, b) => b.receivedAt - a.receivedAt);
}

export async function putOutbox(item: OutboxItem) {
  await (await db()).put("outbox", item);
  changed();
}

export async function updateOutbox(key: string, patch: Partial<OutboxItem>) {
  const d = await db();
  const prev = await d.get("outbox", key);
  if (!prev) return;
  await d.put("outbox", { ...prev, ...patch, updatedAt: Date.now() });
  changed();
}

export async function listOutbox(): Promise<OutboxItem[]> {
  return (await (await db()).getAll("outbox")).sort((a, b) => b.createdAt - a.createdAt);
}
