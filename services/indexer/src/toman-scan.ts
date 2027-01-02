/**
 * Escrow deals whose funding was never reported. The app sends the hawala and
 * then posts the transaction's hash; if that call is lost (the app was closed,
 * no connection) the hawala is in the escrow while the request lapses as if
 * nothing had happened. So the server also looks at every deal the escrow
 * opens, and gives each one it does not know to the flows: a flow takes it only
 * if it fits a request of that very owner, with the same checks as a reported
 * hash. Other people's deals are left alone, as before.
 *
 * Deals from a representative's float have their own scan (toman-purchase-routes.ts).
 */
import type { Hex } from "viem";
import type { DB } from "./db.js";
import type { EscrowChain } from "./toman-escrow-chain.js";

export interface OpenedDeal {
  dealId: bigint;
  owner: string;
  amount: bigint;
  txHash: Hex;
}

/** Nodes behind one address can be some blocks apart: the newest blocks are read again. */
const OVERLAP = 20n;
/** A request has lapsed for good once the search has passed its last moment by this much. */
const MARGIN_S = 60;

export function openedScan(deps: {
  db: DB;
  escrow: EscrowChain | null;
  from: bigint;
  now: () => number;
  known: (dealId: bigint) => boolean;
  /** Each flow's own matching; true: it took the deal. */
  take: ((deal: OpenedDeal) => Promise<boolean>)[];
}) {
  const { db, now } = deps;
  db.exec("CREATE TABLE IF NOT EXISTS toman_opened_scan (id INTEGER PRIMARY KEY CHECK (id = 1), block TEXT NOT NULL)");
  /** Every deal opened before this moment (server clock) was looked at. */
  let searchedTo = 0;

  async function scan(): Promise<void> {
    if (!deps.escrow?.openedFrom) return;
    const start = now();
    const saved = db.prepare("SELECT block FROM toman_opened_scan WHERE id = 1").get() as { block: string } | undefined;
    let from = saved ? BigInt(saved.block) : deps.from;
    from = from > deps.from + OVERLAP ? from - OVERLAP : deps.from;
    for (let i = 0; i < 20; i++) {
      const { deals, next, atHead } = await deps.escrow.openedFrom(from);
      for (const d of deals) {
        if (deps.known(d.dealId)) continue;
        // An error here stops the scan before its cursor moves: the deal is tried again.
        for (const take of deps.take)
          if (await take(d)) {
            console.warn(`[toman] deal ${d.dealId} was funded and never reported: linked from the chain`);
            break;
          }
      }
      db.prepare("INSERT INTO toman_opened_scan (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block").run(next.toString());
      from = next;
      if (atHead) {
        searchedTo = start;
        return;
      }
    }
  }

  return {
    scan,
    /** A request that had until `until` to be funded may still turn out to be funded: do not say that nothing was locked. */
    searching: (until: number | null): boolean => !!deps.escrow?.openedFrom && until !== null && searchedTo < until + MARGIN_S,
  };
}
