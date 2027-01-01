/**
 * TomanEscrow's JudgeRefused logs of the last 31 days, for the watch rules
 * (maintainer-suspicious.ts). The general sync does not index that contract,
 * so they are read here: in block ranges that public RPCs accept, a limited
 * number of them per pass, and kept in sqlite, so a restart reads only what is new.
 */
import type { DB } from "./db.js";

export const REFUSAL_WINDOW_S = 31 * 86_400;
/** Blocks per eth_getLogs: public Celo RPCs refuse more. */
export const REFUSAL_PAGE = 5_000n;
/** The first 31 days of a chain with a block a second are some 540 ranges: about 15 minutes of passes. */
export const REFUSAL_PAGES_PER_PASS = 20;
/** The newest blocks are read again in the next pass: a reorg can still change them. */
export const REFUSAL_REORG_DEPTH = 12n;

export interface JudgeRefusal {
  dealId: string;
  /** The party that refused, and the sarraf it refused as a judge. Lower case. */
  by: string;
  refused: string;
  at: number;
}

export interface RefusalChain {
  /** The escrow: another one starts over. */
  address: string;
  startBlock: bigint;
  head(): Promise<{ number: bigint; timestamp: number }>;
  timeOf(block: bigint): Promise<number>;
  logs(from: bigint, to: bigint): Promise<(Omit<JudgeRefusal, "at"> & { block: bigint; logIndex: number })[]>;
}

export interface RefusalsRead {
  refusals: JudgeRefusal[];
  /** Everything up to the newest block is in. */
  complete: boolean;
  /** The chain did not answer: `refusals` is what was read before. */
  failed: boolean;
}

export function createRefusals(db: DB, chain: RefusalChain): { read(): Promise<RefusalsRead> } {
  db.exec(`
    CREATE TABLE IF NOT EXISTS maintainer_refusals (
      escrow     TEXT NOT NULL,
      block      INTEGER NOT NULL,
      log_index  INTEGER NOT NULL,
      deal_id    TEXT NOT NULL,
      by_account TEXT NOT NULL,
      refused    TEXT NOT NULL,
      at         INTEGER NOT NULL,
      PRIMARY KEY (escrow, block, log_index)
    );
  `);
  const escrow = chain.address.toLowerCase();
  const cursorKey = `maintainer-refusals:${escrow}`;

  /** The next block to read. */
  const cursor = (): bigint | null => {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(cursorKey) as { value: string } | undefined;
    return row ? BigInt(row.value) : null;
  };

  /** A block just before the window, to within one range. */
  async function firstBlock(head: bigint, since: number): Promise<bigint> {
    let before = chain.startBlock;
    let after = head;
    while (after - before > REFUSAL_PAGE) {
      const middle = (before + after) / 2n;
      if ((await chain.timeOf(middle)) < since) before = middle;
      else after = middle;
    }
    return before;
  }

  async function readOn(): Promise<boolean> {
    const head = await chain.head();
    const since = head.timestamp - REFUSAL_WINDOW_S;
    let from = cursor();
    // Never read, or not for longer than the window.
    if (from === null || (head.number - from > REFUSAL_PAGE && (await chain.timeOf(from)) < since)) from = await firstBlock(head.number, since);

    for (let pages = 0; from <= head.number && pages < REFUSAL_PAGES_PER_PASS; pages++) {
      const first: bigint = from;
      const last = first + REFUSAL_PAGE - 1n < head.number ? first + REFUSAL_PAGE - 1n : head.number;
      const logs = await chain.logs(first, last);
      const times = new Map<bigint, number>();
      for (const l of logs) if (!times.has(l.block)) times.set(l.block, await chain.timeOf(l.block));
      const settled = head.number - REFUSAL_REORG_DEPTH;
      const read = (last < settled ? last : settled) + 1n; // may lie before `first`, in the range before this one
      const next = read > chain.startBlock ? read : chain.startBlock;
      db.transaction(() => {
        db.prepare("DELETE FROM maintainer_refusals WHERE escrow = ? AND block >= ?").run(escrow, first);
        const add = db.prepare("INSERT INTO maintainer_refusals (escrow, block, log_index, deal_id, by_account, refused, at) VALUES (?, ?, ?, ?, ?, ?, ?)");
        for (const l of logs) add.run(escrow, l.block, l.logIndex, l.dealId, l.by.toLowerCase(), l.refused.toLowerCase(), times.get(l.block));
        db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(cursorKey, next.toString());
      })();
      from = last + 1n;
    }
    db.prepare("DELETE FROM maintainer_refusals WHERE escrow = ? AND at < ?").run(escrow, since);
    return from > head.number;
  }

  return {
    /** One at a time. Never rejects. */
    async read() {
      let complete = false;
      let failed = false;
      try {
        complete = await readOn();
      } catch {
        failed = true;
      }
      const refusals = db
        .prepare("SELECT deal_id AS dealId, by_account AS by, refused, at FROM maintainer_refusals WHERE escrow = ? ORDER BY block, log_index")
        .all(escrow) as JudgeRefusal[];
      return { refusals, complete, failed };
    },
  };
}
