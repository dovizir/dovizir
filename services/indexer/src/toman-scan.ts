/**
 * Escrow deals whose funding was never reported. The app sends the hawala and
 * then posts the transaction's hash; if that call is lost (the app was closed,
 * no connection) the hawala is in the escrow while the request lapses as if
 * nothing had happened. So the server also looks at every deal the escrow
 * opens, and gives each one it does not know to the flows, with the same
 * checks as a reported hash. Other people's deals are left alone, as before.
 *
 * It never guesses. A deal gets WAIT_S for the app's own report, which names
 * its request exactly; then it is linked only if ONE request of that owner
 * fits it. While more than one fits it waits, and once its time to be paid has
 * passed it is recorded only to be given back.
 *
 * Each deal is read from the chain once, and a pass reads at most READS deals
 * (READS_EACH of one owner), so nobody can hold up the others' deals.
 *
 * Deals from a representative's float have their own scan (toman-purchase-routes.ts).
 */
import type { Hex } from "viem";
import type { DB } from "./db.js";
import type { EscrowChain, FundedDeal } from "./toman-escrow-chain.js";

/** A request that fits a deal. `giveBack`: nobody is asked to pay it any more. */
export interface Fit {
  /** Why it was not linked, or null. */
  link: (giveBack: boolean) => string | null;
}
export interface ScanFlow {
  /** Does this owner have any unfunded request of this amount? (No chain read for anybody else's deals.) */
  asked: (owner: string, amount: bigint) => boolean;
  /** The requests this deal can be the funding of; `fundedAt` by the server's clock. */
  fits: (deal: FundedDeal, fundedAt: number) => Fit[];
}

/** Nodes behind one address can be some blocks apart: the newest blocks are read again. */
export const SCAN_OVERLAP = 20n;
/** A payment sent at a request's last moment can still be mined this much later (it ends after 5 minutes). */
const MARGIN_S = 6 * 60;
const WAIT_S = 60;
const READS = 10;
const READS_EACH = 2;
const KEEP_S = 86_400;

/** Was a deal funded at `fundedAt` while the request (made at `from`, to be funded until `until`) could be? */
export const fundedInTime = (fundedAt: number, from: number, until: number | null): boolean =>
  fundedAt >= from - 120 && (until === null || fundedAt <= until + 10 * 60);

interface Waiting {
  dealId: bigint;
  owner: string;
  tx: Hex;
  seenAt: number;
  fundedAt: number | null;
}

export function openedScan(deps: { db: DB; escrow: EscrowChain | null; from: bigint; now: () => number; known: (dealId: bigint) => boolean; flows: ScanFlow[] }) {
  const { db, now } = deps;
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_opened_scan (id INTEGER PRIMARY KEY CHECK (id = 1), block TEXT NOT NULL);
    -- Deals of somebody who had asked for that amount; settled = 1: linked, or no request fits.
    CREATE TABLE IF NOT EXISTS toman_opened_deals (
      deal      TEXT PRIMARY KEY,
      owner     TEXT NOT NULL,
      amount    TEXT NOT NULL,
      tx        TEXT NOT NULL,
      seen_at   INTEGER NOT NULL,
      tried_at  INTEGER NOT NULL,
      funded_at INTEGER,
      settled   INTEGER NOT NULL DEFAULT 0
    );
  `);
  /** Every deal opened before this moment (server clock) was looked at. */
  let searchedTo = 0;
  /** What the chain said of the waiting deals. */
  const read = new Map<string, FundedDeal>();

  async function look(): Promise<void> {
    const start = now();
    const saved = db.prepare("SELECT block FROM toman_opened_scan WHERE id = 1").get() as { block: string } | undefined;
    let from = saved ? BigInt(saved.block) : deps.from;
    from = from > deps.from + SCAN_OVERLAP ? from - SCAN_OVERLAP : deps.from;
    for (let i = 0; i < 20; i++) {
      const { deals, next, atHead } = await deps.escrow!.openedFrom!(from);
      db.transaction(() => {
        for (const d of deals)
          if (!deps.known(d.dealId) && deps.flows.some((f) => f.asked(d.owner, d.amount)))
            db.prepare("INSERT OR IGNORE INTO toman_opened_deals (deal, owner, amount, tx, seen_at, tried_at) VALUES (?, ?, ?, ?, ?, 0)").run(
              d.dealId.toString(), d.owner, d.amount.toString(), d.txHash, start);
        db.prepare("INSERT INTO toman_opened_scan (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block").run(next.toString());
      })();
      from = next;
      if (atHead) {
        searchedTo = start;
        return;
      }
    }
  }

  const settle = (id: bigint) => {
    db.prepare("UPDATE toman_opened_deals SET settled = 1 WHERE deal = ?").run(id.toString());
    read.delete(id.toString());
  };

  /** Link a waiting deal if exactly one request fits it. */
  function decide(w: Waiting, deal: FundedDeal, fundedAt: number): void {
    const t = now();
    if (Math.max(t - fundedAt, t - w.seenAt) < WAIT_S) return;
    const fits = deps.flows.flatMap((f) => f.fits(deal, fundedAt));
    const over = t - fundedAt >= deal.payBy - deal.blockTime;
    if (fits.length > 1 && !over) return;
    if (fits[0]) {
      const no = fits[0].link(over);
      console.warn(`[toman] deal ${w.dealId} was funded and never reported: ${no && no !== "lapsed" ? `not linked: ${no}` : `linked from the chain${over ? ", to be given back" : ""}`}`);
    }
    settle(w.dealId);
  }

  async function match(): Promise<void> {
    db.prepare("DELETE FROM toman_opened_deals WHERE settled = 1 AND seen_at < ?").run(now() - KEEP_S);
    const rows = db.prepare("SELECT * FROM toman_opened_deals WHERE settled = 0 ORDER BY tried_at, seen_at").all() as Record<string, unknown>[];
    const reads = new Map<string, number>();
    let all = 0;
    for (const x of rows) {
      const w: Waiting = { dealId: BigInt(x.deal as string), owner: x.owner as string, tx: x.tx as Hex, seenAt: x.seen_at as number, fundedAt: x.funded_at as number | null };
      const key = w.dealId.toString();
      if (deps.known(w.dealId)) {
        settle(w.dealId);
        continue;
      }
      try {
        let deal = read.get(key);
        if (!deal) {
          const own = reads.get(w.owner) ?? 0;
          if (all >= READS || own >= READS_EACH) continue;
          all++;
          reads.set(w.owner, own + 1);
          db.prepare("UPDATE toman_opened_deals SET tried_at = ? WHERE deal = ?").run(now(), key);
          deal = (await deps.escrow!.fundedIn(w.tx)).find((d) => d.dealId === w.dealId);
          if (!deal) {
            settle(w.dealId);
            continue;
          }
          read.set(key, deal);
          // By the chain's own clock (a dev chain's may run ahead of the server's).
          w.fundedAt ??= now() - Math.max(0, (deal.headTime ?? deal.blockTime) - deal.blockTime);
          db.prepare("UPDATE toman_opened_deals SET funded_at = ? WHERE deal = ?").run(w.fundedAt, key);
          if (deps.known(w.dealId)) continue;
        }
        decide(w, deal, w.fundedAt!);
      } catch (e) {
        // Tried again on a later pass, for a day; the other deals go on.
        if (now() - w.seenAt > KEEP_S) settle(w.dealId);
        console.log(`[toman] deal ${key}: ${(e as Error).message.split("\n")[0]?.slice(0, 120)}`);
      }
    }
  }

  async function scan(): Promise<void> {
    if (!deps.escrow?.openedFrom) return;
    try {
      await look();
    } finally {
      await match();
    }
  }

  return {
    scan,
    /** A request of `owner` that had until `until` to be funded may still turn out to be funded: do not say that nothing was locked. */
    searching: (until: number | null, owner: string, amount: bigint): boolean =>
      !!deps.escrow?.openedFrom &&
      until !== null &&
      (searchedTo < until + MARGIN_S || !!db.prepare("SELECT 1 FROM toman_opened_deals WHERE settled = 0 AND owner = ? AND amount = ?").get(owner, amount.toString())),
  };
}
