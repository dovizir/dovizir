/**
 * Desk ledger: a sarraf's deposit / sent / returned / redeem history, its own
 * balance, which customers hold its hawala, and the redemption fees its tranche
 * generated. Pure — events in, JSON out.
 *
 * Served as GET /sarraf/:addr/activity.
 */
import * as d from "./derive.js";
import type { DB } from "./db.js";
import type { IndexedEvent } from "./types.js";

export type ActivityKind =
  | "deposit"
  | "sent"
  | "returned"
  | "redeem"
  | "migrate-in"
  | "migrate-out";

export interface ActivityRow {
  kind: ActivityKind;
  txHash: string;
  blockNumber: number;
  blockTime: number;
  /** Who it was sent to / returned by, who redeemed, or the migrating holder. */
  counterparty?: string;
  /** Came through a seal (sealed-activity.ts). */
  sealed?: boolean;
  amount: string;
  /** Redeem: the 90 bps sent to the InsuranceFund.
   *  Deposit: the charge sent to the CostTreasury (absent when zero). */
  fee?: string;
}

export interface Holding {
  holder: string;
  balance: string;
  /** Homed at this sarraf in MemberRegistry. */
  member: boolean;
}

export interface SarrafActivity {
  sarraf: string;
  history: ActivityRow[];
  /** The sarraf's own balance of its tranche ("your hawala"). */
  held: string;
  /** Everyone else's balances ("with customers"); excludes the sarraf. */
  circulation: Holding[];
  totals: {
    sent: string;
    returned: string;
    redeemed: string;
    fees: string;
    /** Issuance fees this sarraf paid (not part of `fees`). */
    issuanceFees?: string;
    redemptionCount: number;
  };
}

const lc = (a: string | undefined) => (a ?? "").toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";

/** `told`: the events as the history should tell them (sealed-activity.ts); balances always use `events`. */
export function sarrafActivity(events: IndexedEvent[], sarraf: string, limit = 200, told = events): SarrafActivity {
  const s = lc(sarraf);
  const tranche = d.trancheIdOf(s);
  const history: ActivityRow[] = [];
  const bal = new Map<string, bigint>();
  // IssuanceFeeCharged precedes its Deposited in the same transaction.
  let pending: { txHash: string; fee: string } | null = null;
  let issuanceFees = 0n;

  for (const e of events) {
    if (e.contract === "iouToken" && e.event === "TransferSingle" && e.args.id === tranche) {
      const v = BigInt(e.args.value);
      const from = lc(e.args.from);
      const to = lc(e.args.to);
      if (from !== ZERO) bal.set(from, (bal.get(from) ?? 0n) - v);
      if (to !== ZERO) bal.set(to, (bal.get(to) ?? 0n) + v);
    }
  }

  for (const e of told) {
    if (e.contract === "reservePool") {
      const base = { txHash: e.txHash, blockNumber: e.blockNumber, blockTime: e.blockTime, amount: e.args.amount };
      if (e.event === "Deposited" && lc(e.args.sarraf) === s) {
        history.push({ kind: "deposit", ...base, ...(pending?.txHash === e.txHash ? { fee: pending.fee } : {}) });
        pending = null;
      } else if (e.event === "IssuanceFeeCharged" && lc(e.args.sarraf) === s) {
        pending = { txHash: e.txHash, fee: e.args.fee };
        issuanceFees += BigInt(e.args.fee);
      }
      else if (e.event === "Redeemed" && lc(e.args.sarraf) === s)
        history.push({ kind: "redeem", ...base, counterparty: lc(e.args.holder), fee: e.args.fee });
      else if (e.event === "Migrated" && lc(e.args.toSarraf) === s)
        history.push({ kind: "migrate-in", ...base, counterparty: lc(e.args.holder) });
      else if (e.event === "Migrated" && lc(e.args.fromSarraf) === s)
        history.push({ kind: "migrate-out", ...base, counterparty: lc(e.args.holder) });
    } else {
      const own = d.ownTransfer(e, s);
      if (own)
        history.push({
          kind: own.direction,
          txHash: e.txHash,
          blockNumber: e.blockNumber,
          blockTime: e.blockTime,
          counterparty: own.counterparty,
          amount: own.amount.toString(),
          ...(e.args.sealed ? { sealed: true } : {}),
        });
    }
  }

  const members = new Set(d.membersOf(events, s));
  const circulation: Holding[] = [...bal.entries()]
    .filter(([holder, b]) => holder !== s && b > 0n)
    .sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : 0))
    .map(([holder, b]) => ({ holder, balance: b.toString(), member: members.has(holder) }));

  const pnl = d.sarrafPnl(events, s);
  history.reverse(); // newest first
  return {
    sarraf: s,
    history: history.slice(0, limit),
    held: (bal.get(s) ?? 0n).toString(),
    circulation,
    totals: {
      sent: pnl.sentVolume,
      returned: pnl.returnedVolume,
      redeemed: pnl.redemptionVolume,
      fees: pnl.feesGenerated,
      ...(issuanceFees > 0n ? { issuanceFees: issuanceFees.toString() } : {}),
      redemptionCount: pnl.redemptionCount,
    },
  };
}

export interface HolderTransfer {
  direction: "in" | "out";
  /** The other side; the zero address for a mint (issue) or burn (redeem). */
  counterparty: string;
  amount: string;
  /** IOU tranche id (= the issuing sarraf as a uint). */
  id: string;
  txHash: string;
  blockNumber: number;
  blockTime: number;
  /** Came through a seal (sealed-activity.ts). */
  sealed?: boolean;
}

/**
 * A holder's IOU transfers (mints count as "in", burns as "out"), newest first.
 * Served as GET /member/:addr/activity for the consumer home's "Recent activity".
 * It replaces a client-side eth_getLogs scan, which on Celo (1 s blocks) reached
 * back only a few hours and failed on RPC block-range caps (forno: 5,000 blocks).
 */
export function holderActivity(events: IndexedEvent[], holder: string, limit = 20): HolderTransfer[] {
  const h = holder.toLowerCase();
  const rows: HolderTransfer[] = [];
  for (const e of events) {
    if (e.contract !== "iouToken" || e.event !== "TransferSingle") continue;
    const from = e.args.from?.toLowerCase();
    const to = e.args.to?.toLowerCase();
    if ((from !== h && to !== h) || from === to || BigInt(e.args.value ?? "0") === 0n) continue;
    const incoming = to === h;
    rows.push({
      direction: incoming ? "in" : "out",
      counterparty: (incoming ? from : to) ?? "0x0000000000000000000000000000000000000000",
      amount: e.args.value,
      id: e.args.id,
      txHash: e.txHash,
      blockNumber: e.blockNumber,
      blockTime: e.blockTime,
      ...(e.args.sealed ? { sealed: true } : {}),
    });
  }
  rows.sort((a, b) => b.blockNumber - a.blockNumber || 0);
  return rows.slice(0, Math.max(1, Math.min(limit, 100)));
}

/**
 * Transactions that moved exactly `amount` from `from` to `to` since `since`,
 * newest first. A customer who sent their hawala but whose app lost the hash
 * reports "sent" without one: members never handle transaction hashes.
 */
export function findTransfers(db: DB, q: { from: string; to: string; amount: bigint; since: number; until: number }): string[] {
  const rows = db
    .prepare(
      `SELECT tx_hash, args FROM events WHERE contract = 'iouToken' AND event = 'TransferSingle'
       AND block_time BETWEEN ? AND ? ORDER BY block_number DESC, log_index DESC`,
    )
    .all(q.since, q.until) as { tx_hash: string; args: string }[];
  return rows
    .filter((r) => {
      const a = JSON.parse(r.args) as Record<string, string>;
      return lc(a.from) === lc(q.from) && lc(a.to) === lc(q.to) && BigInt(a.value ?? "0") === q.amount;
    })
    .map((r) => r.tx_hash);
}
