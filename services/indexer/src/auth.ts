/**
 * Shared signature plumbing for the indexer's authenticated endpoints.
 *
 *  - `verifierOf` picks the chain client when there is one (ERC-1271 for a
 *    deployed smart account, ERC-6492 for a counterfactual one, ECDSA for an
 *    EOA) and falls back to pure ECDSA otherwise. Any throw → false (an RPC
 *    outage fails CLOSED, never open). The zero address never signs: a broken
 *    signature recovers to it, so the on-chain validator says yes.
 *  - `consumeOnce` makes a signed authorisation single-use: the EIP-712 digest
 *    (not the signature bytes — smart-account signatures have many valid
 *    encodings of one message) is recorded until the message expires.
 */
import { hashTypedData, verifyTypedData, zeroAddress } from "viem";
import type { TypedDataVerifier } from "@dovizir/sdk";
import type { DB } from "./db.js";

export function verifierOf(chain?: TypedDataVerifier): TypedDataVerifier {
  return chain ?? { verifyTypedData: (x: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(x) };
}

export async function verifySigned(
  verifier: TypedDataVerifier,
  signer: string,
  typed: Record<string, unknown>,
  signature: string,
): Promise<boolean> {
  if (signer === zeroAddress) return false;
  try {
    return (await verifier.verifyTypedData({ address: signer, ...typed, signature })) === true;
  } catch {
    return false;
  }
}

export function initAuthSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS used_authorisations (
      digest     TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `);
}

/**
 * Record `typed`'s digest as used. Returns false if it was already used.
 * Synchronous, so two concurrent requests that both passed the (async)
 * signature check still race on the PRIMARY KEY and only one wins.
 */
/** One IOU transfer pays for one thing: a ramp order's cash-out or a representative's toman bought with hawala. */
export const iouSentTxKey = (h: string) =>
  ({ domain: { name: "iou-sent-tx" }, types: { Tx: [{ name: "h", type: "string" }] }, primaryType: "Tx", message: { h: h.toLowerCase() } }) as const;

export function wasUsed(db: DB, typed: Record<string, unknown>): boolean {
  return !!db.prepare("SELECT 1 FROM used_authorisations WHERE digest = ?").get(hashTypedData(typed as never));
}

export function consumeOnce(db: DB, typed: Record<string, unknown>, expiresAt: number, now: number): boolean {
  const digest = hashTypedData(typed as never);
  db.prepare("DELETE FROM used_authorisations WHERE expires_at < ?").run(now);
  const r = db
    .prepare("INSERT OR IGNORE INTO used_authorisations (digest, expires_at) VALUES (?, ?)")
    .run(digest, expiresAt);
  return r.changes === 1;
}
