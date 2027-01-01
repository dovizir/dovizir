/**
 * Names for the other side of a transfer or an order, so members and shops
 * read a person, never an address.
 */
import { sarrafSlug } from "@dovizir/sdk";
import type { DB } from "./db.js";
import { handleOfAccount } from "./directory.js";

const ZERO = "0x0000000000000000000000000000000000000000";

export type Party =
  /** Mint or burn: an issue (cash-in) or a redeem (cash-out). */
  | { kind: "protocol" }
  /** A sealed payment on its way: it has not arrived anywhere yet. */
  | { kind: "waiting" }
  | { kind: "sarraf"; name: string | null; slug: string; handle: string | null }
  | { kind: "member"; handle: string | null };

export interface LabelDeps {
  db: DB;
  isSarraf: (account: string) => boolean;
  sarrafName: (sarraf: string) => string | null;
}

export function partyOf(deps: LabelDeps, account: string): Party {
  const a = account.toLowerCase();
  if (a === ZERO) return { kind: "protocol" };
  const handle = handleOfAccount(deps.db, a);
  if (deps.isSarraf(a)) return { kind: "sarraf", name: deps.sarrafName(a), slug: sarrafSlug(a), handle };
  return { kind: "member", handle };
}
