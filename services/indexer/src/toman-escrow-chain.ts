/**
 * What the toman sale routes and the keeper read from (and the keeper sends
 * to) TomanEscrow. An interface, so the routes and the keeper are tested
 * against a fake chain; `viemEscrowChain` is the real one.
 *
 * Reads are by the deal's id and part ids, plus the deal's events: a part
 * that was confirmed and then paid out ends Closed with no PartClosed event,
 * while a part given back or divided emits PartClosed — so `partsOf` tells
 * "paid to the payee" from "returned" by the events, not by the state alone.
 */
import { decodeEventLog, parseAbiItem, type Hex, type PublicClient, type WalletClient } from "viem";
import { iouTokenAbi, tomanEscrowAbi } from "@dovizir/sdk";

export type PartState = "waiting" | "sent" | "confirmed" | "disputed" | "undecided" | "closed";
const STATES: PartState[] = ["waiting", "sent", "confirmed", "disputed", "undecided", "closed"];

export interface FundedDeal {
  dealId: bigint;
  owner: string;
  sarraf: string;
  customer: string;
  trancheId: bigint;
  amount: bigint;
  payBy: number;
  customerPays: boolean;
  floatRep: string;
  block: number;
  /** The funding block's timestamp: payBy − blockTime is the time left, whatever the chain's clock says. */
  blockTime: number;
  /** The chain head's timestamp when this was read (a link made late has less of payBy left). */
  headTime?: number;
  /** Flow 2: opened as paid in cash (silence then never releases it). */
  cash?: boolean;
  parts: { id: number; amount: bigint; who: string; toWho: boolean }[];
}

export interface PartNow {
  id: number;
  state: PartState;
  amount: bigint;
  /** Hawala the payee got when the part closed: all of it if confirmed and paid, else what a divide gave. */
  toPayee: bigint;
  /** Closed after being confirmed (paid in full), not given back or divided. */
  paid: boolean;
  /**
   * Confirmed (or paid) because nobody answered: the receiver never said the
   * toman arrived, and until the payout "not received" still stops it.
   */
  bySilence?: boolean;
  drawBlock: bigint;
  judge1: string;
  /** Who pays the toman now (a large sale's sarraf may give a part to another representative). */
  payer?: string;
}

export interface EscrowChain {
  address: string;
  /** The deals a transaction opened in this escrow (DealOpened + its PartAdded). */
  fundedIn(txHash: Hex): Promise<FundedDeal[]>;
  partsOf(dealId: bigint, count: number, fromBlock: number): Promise<PartNow[]>;
  /** How many parts a deal has now (a large sale's sarraf may split one). Absent: the count stays as funded. */
  partCount?(dealId: bigint): Promise<number>;
  evidenceUsed(hash: Hex): Promise<boolean>;
  /** Flow 2: the hawala a sarraf has set aside for a representative and not put in a deal. */
  floatOf(sarraf: string, rep: string, trancheId: bigint): Promise<bigint>;
  /** The floats a transaction set (FloatSet events): which tranches a sarraf set aside, and for whom. */
  floatSetIn(txHash: Hex): Promise<{ sarraf: string; rep: string; trancheId: bigint; amount: bigint }[]>;
  /**
   * Hawala that moved from `from` to `to` in one successful transaction (IouToken
   * TransferSingle / TransferBatch events): what "the hawala arrived" means when a
   * representative buys toman with hawala. null = the transaction failed.
   * Throws while no node knows it.
   */
  hawalaSent(txHash: Hex, from: string, to: string): Promise<{ amount: bigint; trancheIds: bigint[]; byTranche: { trancheId: bigint; amount: bigint }[]; blockTime: number; headTime: number } | null>;
  /**
   * Flow 2 deals (DealOpened with a float representative) opened in blocks
   * `fromBlock`..min(head, fromBlock + page − 1), and the next block to scan. A
   * representative can hold the float for anyone on chain; the server records
   * every such deal so none escapes the ledger.
   */
  floatDealsFrom(fromBlock: bigint): Promise<{ deals: (Omit<FundedDeal, "parts"> & { txHash?: Hex })[]; next: bigint }>;
  /** The other deals (no float), from `fromBlock` one page on; `atHead`: that page ends at the newest block (toman-scan.ts). */
  openedFrom?(fromBlock: bigint): Promise<{ deals: { dealId: bigint; owner: string; amount: bigint; txHash: Hex }[]; next: bigint; atHead: boolean }>;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const lc = (a: string) => a.toLowerCase();
const OPENED_EVENT = parseAbiItem(
  "event DealOpened(uint256 indexed id, address indexed owner, address indexed sarraf, address customer, uint256 trancheId, uint256 amount, uint64 payBy, bool customerPays, address floatRep)",
);
const PART_CLOSED = parseAbiItem("event PartClosed(uint256 indexed id, uint256 partId, uint256 toPayee, uint256 toOwner)");
const PART_STATUS = parseAbiItem("event PartStatus(uint256 indexed id, uint256 partId, uint8 state, address indexed by, bytes32 ref)");

export function viemEscrowChain(client: PublicClient, address: `0x${string}`, iouToken?: `0x${string}`): EscrowChain {
  const read = <T>(functionName: string, args: readonly unknown[], blockNumber?: bigint) =>
    client.readContract({ address, abi: tomanEscrowAbi, functionName, args, blockNumber } as never) as Promise<T>;
  return {
    address: lc(address),
    async fundedIn(txHash) {
      const r = await client.getTransactionReceipt({ hash: txHash });
      if (r.status !== "success") return [];
      const [fb, head] = await Promise.all([client.getBlock({ blockNumber: r.blockNumber }), client.getBlock({ blockTag: "latest" })]);
      const blockTime = Number(fb.timestamp);
      const headTime = Number(head.timestamp);
      const opened = new Map<string, FundedDeal>();
      for (const log of r.logs) {
        if (lc(log.address) !== lc(address)) continue;
        let ev: { eventName: string; args: Record<string, unknown> };
        try {
          ev = decodeEventLog({ abi: tomanEscrowAbi, data: log.data, topics: log.topics }) as never;
        } catch {
          continue;
        }
        const a = ev.args;
        if (ev.eventName === "DealOpened") {
          opened.set(String(a.id), {
            dealId: a.id as bigint,
            owner: lc(a.owner as string),
            sarraf: lc(a.sarraf as string),
            customer: lc(a.customer as string),
            trancheId: a.trancheId as bigint,
            amount: a.amount as bigint,
            payBy: Number(a.payBy),
            customerPays: a.customerPays as boolean,
            floatRep: lc(a.floatRep as string),
            block: Number(r.blockNumber),
            blockTime,
            headTime,
            parts: [],
          });
        } else if (ev.eventName === "PartAdded") {
          opened.get(String(a.id))?.parts.push({ id: Number(a.partId), amount: a.amount as bigint, who: lc(a.who as string), toWho: a.toWho as boolean });
        }
      }
      // The event does not say how the customer pays; the deal does.
      for (const x of opened.values()) if (x.floatRep !== ZERO) x.cash = (await read<{ cash: boolean }>("dealOf", [x.dealId])).cash;
      return [...opened.values()];
    },
    async partsOf(dealId, count, fromBlock) {
      // Events and states of one block: a part paid out between two reads would look given back.
      const head = await client.getBlockNumber({ cacheTime: 0 });
      const [closedLogs, statusLogs] = await Promise.all([
        client.getLogs({ address, event: PART_CLOSED, args: { id: dealId }, fromBlock: BigInt(fromBlock), toBlock: head }),
        client.getLogs({ address, event: PART_STATUS, args: { id: dealId }, fromBlock: BigInt(fromBlock), toBlock: head }),
      ]);
      const closedBy = new Map<number, bigint>();
      for (const l of closedLogs) closedBy.set(Number(l.args.partId), l.args.toPayee as bigint);
      const confirmed = new Set<number>();
      for (const l of statusLogs) if (Number(l.args.state) === 2) confirmed.add(Number(l.args.partId));
      const out: PartNow[] = [];
      for (let i = 0; i < count; i++) {
        const p = await read<{ amount: bigint; toPayee: bigint; state: number; drawBlock: bigint; judge1: string; payer: string; silenceReleases: boolean }>("partOf", [dealId, BigInt(i)], head);
        const state = STATES[Number(p.state)] ?? "closed";
        // A node that is behind may answer without the newest events: ask again later, do not guess.
        if (state === "closed" && !confirmed.has(i) && !closedBy.has(i)) throw new Error(`deal ${dealId} part ${i}: closed, but its events are missing`);
        const paid = state === "closed" && confirmed.has(i) && !closedBy.has(i);
        out.push({
          id: i,
          state,
          amount: p.amount,
          toPayee: paid ? p.amount : (closedBy.get(i) ?? p.toPayee),
          paid,
          // The receiver's own confirmation clears the flag.
          bySilence: (paid || state === "confirmed") && p.silenceReleases,
          drawBlock: p.drawBlock,
          judge1: lc(p.judge1 ?? ZERO),
          payer: lc(p.payer ?? ZERO),
        });
      }
      return out;
    },
    partCount: async (dealId) => Number(await read<bigint>("partCount", [dealId])),
    evidenceUsed: (hash) => read<boolean>("usedEvidence", [hash]),
    floatOf: (sarraf, rep, trancheId) => read<bigint>("floatOf", [sarraf, rep, trancheId]),
    async floatSetIn(txHash) {
      const r = await client.getTransactionReceipt({ hash: txHash });
      if (r.status !== "success") return [];
      const out: { sarraf: string; rep: string; trancheId: bigint; amount: bigint }[] = [];
      for (const log of r.logs) {
        if (lc(log.address) !== lc(address)) continue;
        try {
          const ev = decodeEventLog({ abi: tomanEscrowAbi, data: log.data, topics: log.topics }) as never as { eventName: string; args: Record<string, unknown> };
          if (ev.eventName === "FloatSet")
            out.push({ sarraf: lc(ev.args.sarraf as string), rep: lc(ev.args.rep as string), trancheId: ev.args.trancheId as bigint, amount: ev.args.amount as bigint });
        } catch {
          /* another event */
        }
      }
      return out;
    },
    async hawalaSent(txHash, from, to) {
      if (!iouToken) return null;
      // Not known (yet, or to this node): an error, so that the caller asks again.
      const r = await client.getTransactionReceipt({ hash: txHash });
      if (r.status !== "success") return null;
      let amount = 0n;
      const ids = new Set<bigint>();
      const per = new Map<bigint, bigint>();
      const add = (id: bigint, v: bigint) => (ids.add(id), per.set(id, (per.get(id) ?? 0n) + v), (amount += v));
      for (const log of r.logs) {
        if (lc(log.address) !== lc(iouToken)) continue;
        let ev: { eventName: string; args: Record<string, unknown> };
        try {
          ev = decodeEventLog({ abi: iouTokenAbi, data: log.data, topics: log.topics }) as never;
        } catch {
          continue;
        }
        if (lc(String(ev.args.from)) !== lc(from) || lc(String(ev.args.to)) !== lc(to)) continue;
        if (ev.eventName === "TransferSingle") add(ev.args.id as bigint, ev.args.value as bigint);
        else if (ev.eventName === "TransferBatch") {
          const vs = ev.args.values as bigint[];
          (ev.args.ids as bigint[]).forEach((id, i) => add(id, vs[i] ?? 0n));
        }
      }
      const [b, h] = await Promise.all([client.getBlock({ blockNumber: r.blockNumber }), client.getBlock({ blockTag: "latest" })]);
      return { amount, trancheIds: [...ids], byTranche: [...per].map(([trancheId, a]) => ({ trancheId, amount: a })), blockTime: Number(b.timestamp), headTime: Number(h.timestamp) };
    },
    async openedFrom(fromBlock) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (fromBlock > head) return { deals: [], next: fromBlock, atHead: true };
      const to = fromBlock + 4_999n < head ? fromBlock + 4_999n : head;
      const logs = await client.getLogs({ address, event: OPENED_EVENT, fromBlock, toBlock: to });
      const deals = logs
        .filter((l) => lc(l.args.floatRep ?? ZERO) === ZERO)
        .map((l) => ({ dealId: l.args.id!, owner: lc(l.args.owner!), amount: l.args.amount!, txHash: l.transactionHash! }));
      return { deals, next: to + 1n, atHead: to === head };
    },
    async floatDealsFrom(fromBlock) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (fromBlock > head) return { deals: [], next: fromBlock };
      const to = fromBlock + 4_999n < head ? fromBlock + 4_999n : head;
      const logs = await client.getLogs({ address, event: OPENED_EVENT, fromBlock, toBlock: to });
      const deals = [];
      const times = new Map<bigint, number>();
      let headTime: number | undefined;
      for (const l of logs) {
        const a = l.args as Record<string, unknown>;
        if (!a.floatRep || lc(a.floatRep as string) === ZERO) continue;
        const deal = await read<{ sarraf: string; cash: boolean }>("dealOf", [a.id]);
        // A node behind the one that gave the event knows nothing of the deal yet: try again later.
        if (lc(deal.sarraf) !== lc(a.sarraf as string)) throw new Error(`deal ${a.id} is not on this node yet`);
        headTime ??= Number((await client.getBlock({ blockNumber: head })).timestamp);
        if (!times.has(l.blockNumber!)) times.set(l.blockNumber!, Number((await client.getBlock({ blockNumber: l.blockNumber! })).timestamp));
        deals.push({
          dealId: a.id as bigint,
          owner: lc(a.owner as string),
          sarraf: lc(a.sarraf as string),
          customer: lc(a.customer as string),
          trancheId: a.trancheId as bigint,
          amount: a.amount as bigint,
          payBy: Number(a.payBy),
          customerPays: a.customerPays as boolean,
          floatRep: lc(a.floatRep as string),
          cash: deal.cash,
          block: Number(l.blockNumber),
          blockTime: times.get(l.blockNumber!)!,
          headTime,
          txHash: l.transactionHash!,
        });
      }
      return { deals, next: to + 1n };
    },
  };
}

// ======================================================================= keeper

/**
 * The toman keeper: a server job that moves escrow deadlines nobody else
 * might, so silence never costs a party:
 *
 *  - drawJudges as soon as a dispute's (or a refusal's) committed block
 *    exists. If nobody draws while its hash is readable the draw is rerolled,
 *    and a party who dislikes the judges could wait for that; the other side's
 *    app should draw, and the keeper makes sure someone does.
 *  - settle once dueAt has passed (Waiting past the deal's time → back to the
 *    owner; Sent and unanswered for 3 days → counted as received and paid out
 *    with the deal's other parts if it was marked with a receipt and its code,
 *    else disputed; judges silent → Undecided). The escrow decides which, and
 *    adds any paused time to dueAt.
 *  - payOut when the deal's confirmed parts wait only for a disputed one.
 *
 * It sends from its own key (TOMAN_KEEPER_KEY, an EOA paying its own gas): no
 * server job sent transactions before, and none of these calls needs a party's
 * key or the paymaster. The same key relays a receiver's signed "not received"
 * (disputeBySignature) when their own step cannot be paid for. No key: the
 * keeper is OFF (fail closed: never another key), and the parties' apps remain
 * the only ones who draw or settle.
 */
export interface KeeperChain {
  head(): Promise<{ number: bigint; timestamp: number }>;
  /** Deal and part ids that events since `fromBlock` (inclusive) mention: opened deals, new parts (a split adds one), disputes, refusals. */
  touched(fromBlock: bigint, toBlock: bigint): Promise<{ dealId: bigint; partId: number | null; parts?: number }[]>;
  partCount(dealId: bigint): Promise<number>;
  part(dealId: bigint, partId: number): Promise<{ state: PartState; drawBlock: bigint; judge1: string; due: number; amount?: bigint }>;
  deal(dealId: bigint): Promise<{ open: number; confirmed: number }>;
  /** Throws {@link NotSent} when nothing was sent, any other error when it was sent (and paid for) and failed. */
  send(functionName: "drawJudges" | "settle" | "payOut", args: bigint[]): Promise<void>;
}

/**
 * Sends the confirmer's signed "not received" (disputeBySignature). Throws
 * {@link NotSent} when nothing was sent (the escrow would refuse it, or the
 * keeper's key cannot pay), any other error when it was sent and failed.
 */
export type NotReceivedRelay = (dealId: bigint, partId: number, reason: number, signature: Hex) => Promise<void>;
export class NotSent extends Error {}
/**
 * The gas one relayed answer may use, whoever signs it: the signer's own wallet
 * contract checks the signature, and it could use up whatever it is given. A
 * passkey wallet's answer takes about 90,000 where the chain itself checks
 * P-256 signatures, as Celo does (ops/qa/e2e-toman-dispute.mjs measures it).
 */
export const RELAY_GAS = 250_000n;
/** Gas the keeper's key keeps for its own steps (settling, judges): a relayed answer never uses it. */
export const KEEPER_RESERVE_GAS = 3_000_000n;
/**
 * Added to the estimate of a step that can pay out. A payee's contract may use
 * more gas when the step is mined than when it was estimated; the escrow gives
 * each payee up to 150,000 and keeps 60,000 to book what failed (TomanEscrow
 * PAY_GAS, PAY_RESERVE), and reverts when it cannot. Room for three payees.
 */
export const PAYOUT_ROOM = 3n * 210_000n;
/** A part this small, in a deal the server did not record, is nobody's the keeper pays for (1 USDT). */
export const MIN_STRANGER_PART = 1_000_000n;

export interface KeeperStore {
  cursor(): bigint | null;
  setCursor(b: bigint): void;
  /** `now`: look at it on the next pass even if it was backed off (a dispute or a refusal just happened). */
  watch(dealId: bigint, partId: number, now?: boolean): void;
  unwatch(dealId: bigint, partId: number): void;
  /** The parts to look at, longest waiting first: whoever fills the list only makes it go round more slowly. */
  watched(): { dealId: bigint; partId: number; retryAt: number }[];
  backoff(dealId: bigint, partId: number, until: number): void;
  /** How many of a part's transactions in a row were mined and failed. `failed` adds one and returns the count, `worked` forgets them. */
  failed(dealId: bigint, partId: number): number;
  worked(dealId: bigint, partId: number): void;
  /** Transactions spent on deals the server did not record, by the chain's clock. */
  strangerSent(at: number): void;
  strangerSends(since: number): number;
}

export function keeperStore(db: import("./db.js").DB): KeeperStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_keeper_watch (
      deal     TEXT NOT NULL,
      part     INTEGER NOT NULL,
      retry_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (deal, part)
    );
    CREATE TABLE IF NOT EXISTS toman_keeper_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), block TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS toman_keeper_strangers (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
  `);
  const cols = db.prepare("PRAGMA table_info(toman_keeper_watch)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "fails")) db.exec("ALTER TABLE toman_keeper_watch ADD COLUMN fails INTEGER NOT NULL DEFAULT 0");
  return {
    cursor: () => {
      const x = db.prepare("SELECT block FROM toman_keeper_cursor WHERE id = 1").get() as { block: string } | undefined;
      return x ? BigInt(x.block) : null;
    },
    setCursor: (b) => void db.prepare("INSERT INTO toman_keeper_cursor (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block").run(b.toString()),
    watch: (d, p, now) =>
      void db
        .prepare(`INSERT INTO toman_keeper_watch (deal, part) VALUES (?, ?) ON CONFLICT(deal, part) DO ${now ? "UPDATE SET retry_at = 0" : "NOTHING"}`)
        .run(d.toString(), p),
    unwatch: (d, p) => void db.prepare("DELETE FROM toman_keeper_watch WHERE deal = ? AND part = ?").run(d.toString(), p),
    watched: () =>
      (db.prepare("SELECT deal, part, retry_at FROM toman_keeper_watch ORDER BY retry_at, CAST(deal AS INTEGER), part LIMIT 500").all() as { deal: string; part: number; retry_at: number }[]).map(
        (x) => ({ dealId: BigInt(x.deal), partId: x.part, retryAt: x.retry_at }),
      ),
    backoff: (d, p, until) => void db.prepare("UPDATE toman_keeper_watch SET retry_at = ? WHERE deal = ? AND part = ?").run(until, d.toString(), p),
    failed: (d, p) =>
      (db.prepare("UPDATE toman_keeper_watch SET fails = fails + 1 WHERE deal = ? AND part = ? RETURNING fails").get(d.toString(), p) as { fails: number } | undefined)?.fails ?? 1,
    worked: (d, p) => void db.prepare("UPDATE toman_keeper_watch SET fails = 0 WHERE deal = ? AND part = ?").run(d.toString(), p),
    strangerSent: (at) => void db.prepare("INSERT INTO toman_keeper_strangers (at) VALUES (?)").run(at),
    strangerSends: (since) => {
      db.prepare("DELETE FROM toman_keeper_strangers WHERE at <= ?").run(since);
      return (db.prepare("SELECT COUNT(*) AS n FROM toman_keeper_strangers").get() as { n: number }).n;
    },
  };
}

export interface KeeperDeps {
  chain: KeeperChain;
  store: KeeperStore;
  /** First block to scan when there is no cursor yet (the deployment's start block). */
  startBlock: bigint;
  /** Blocks per getLogs page. */
  pageSize?: bigint;
  /** Told after the keeper moved a deal (the sale routes re-read it). */
  onMoved?: (dealId: bigint) => void;
  log?: (m: string) => void;
  /**
   * Whether a deal is one of ours (the server recorded it). Anyone holding hawala
   * can open escrow deals of 12 one-unit parts, and any member of the sarraf can
   * be their payer and mark all 12 sent in one call: two cheap transactions that
   * would make the keeper pay for 36. So for a deal it does not know the keeper
   *  - drops a Waiting part past its time: its owner can settle it;
   *  - drops a part below {@link MIN_STRANGER_PART};
   *  - sends at most `strangerSends` transactions a day, all such deals together.
   * The parties can take every one of these steps themselves, and a deal linked
   * later is watched again ({@link watchDeal}). Absent: every deal (tests).
   */
  known?: (dealId: bigint) => boolean;
  /** Most transactions a day for deals the server did not record. Default 20. */
  strangerSends?: number;
  /** Most transactions one pass pays for, also those that fail (a burst waits for the next pass). Default 10. */
  maxSends?: number;
  /** Seconds between looks at a part with nothing to do (sooner when its due time comes first). Default 30. */
  idleSeconds?: number;
}

/** A Waiting part is looked at again after a day at most: marked sent meanwhile, it still has its three days. */
const WAITING_IDLE_S = 86_400;

/** The server has just linked a deal (with this many parts) to a record of its own. */
export type OnLinked = (dealId: bigint, parts: number) => void;

/** Watch every part of a deal now: a deal linked late may have been dropped before. */
export function watchDeal(store: KeeperStore, dealId: bigint, parts: number): void {
  for (let i = 0; i < parts; i++) store.watch(dealId, i, true);
}

/** One pass: scan new events, then act on every watched part that is due. Returns what it sent. */
export async function keeperTick(k: KeeperDeps): Promise<{ sent: string[] }> {
  const log = k.log ?? (() => {});
  const sent: string[] = [];
  let paid = 0; // transactions mined, also those that reverted
  const head = await k.chain.head();
  const page = k.pageSize ?? 5_000n;
  let from = k.store.cursor() ?? k.startBlock;
  while (from <= head.number) {
    const to = from + page - 1n < head.number ? from + page - 1n : head.number;
    for (const t of await k.chain.touched(from, to)) {
      if (t.partId !== null) k.store.watch(t.dealId, t.partId, true);
      else {
        const n = t.parts ?? (await k.chain.partCount(t.dealId));
        for (let i = 0; i < n; i++) k.store.watch(t.dealId, i);
      }
    }
    from = to + 1n;
    k.store.setCursor(from);
  }
  const paidOut = new Set<string>();
  const maxSends = k.maxSends ?? 10;
  const idle = k.idleSeconds ?? 30;
  for (const w of k.store.watched()) {
    if (w.retryAt > head.timestamp) continue;
    if (paid >= maxSends) break;
    const tag = `${w.dealId}/${w.partId}`;
    try {
      const p = await k.chain.part(w.dealId, w.partId);
      const over = p.due !== 0 && head.timestamp >= p.due;
      const stranger = !!k.known && !k.known(w.dealId);
      if (p.state === "closed" || (stranger && ((p.state === "waiting" && over) || (p.amount !== undefined && p.amount < MIN_STRANGER_PART)))) {
        k.store.unwatch(w.dealId, w.partId);
        continue;
      }
      let act: { fn: "drawJudges" | "settle" | "payOut"; args: bigint[] } | null = null;
      if (p.state === "disputed" && p.drawBlock !== 0n && head.number > p.drawBlock) act = { fn: "drawJudges", args: [w.dealId, BigInt(w.partId)] };
      else if (over) act = { fn: "settle", args: [w.dealId, BigInt(w.partId)] };
      else if ((p.state === "confirmed" || p.state === "disputed" || p.state === "undecided") && !paidOut.has(String(w.dealId))) {
        const d = await k.chain.deal(w.dealId);
        if (d.open === 0 && d.confirmed > 0) act = { fn: "payOut", args: [w.dealId] };
      }
      if (!act) {
        // A draw waiting for its committed block is looked at every pass (its hash is readable only so long).
        if (p.state === "disputed" && p.drawBlock !== 0n) continue;
        // Nothing yet: look again after a while, or when its time comes (a dispute resets this).
        const next = head.timestamp + (p.state === "waiting" ? WAITING_IDLE_S : idle);
        k.store.backoff(w.dealId, w.partId, p.due > head.timestamp ? Math.min(p.due, next) : next);
        continue;
      }
      if (stranger && k.store.strangerSends(head.timestamp - 86_400) >= (k.strangerSends ?? 20)) {
        k.store.backoff(w.dealId, w.partId, head.timestamp + 3_600);
        continue;
      }
      try {
        await k.chain.send(act.fn, act.args);
      } catch (e) {
        if (e instanceof NotSent) throw e;
        // Mined and failed, so it was paid for: it counts, and each one in a row doubles the wait.
        paid++;
        if (stranger) k.store.strangerSent(head.timestamp);
        const n = k.store.failed(w.dealId, w.partId);
        k.store.backoff(w.dealId, w.partId, head.timestamp + Math.min(60 * 2 ** (n - 1), 86_400));
        log(`[toman-keeper] ${tag}: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
        continue;
      }
      paid++;
      if (stranger) k.store.strangerSent(head.timestamp);
      k.store.worked(w.dealId, w.partId);
      if (act.fn === "payOut") paidOut.add(String(w.dealId));
      sent.push(`${act.fn} ${tag}`);
      log(`[toman-keeper] ${act.fn} deal ${tag}`);
      k.onMoved?.(w.dealId);
    } catch (e) {
      // Nothing was sent (someone was first, not due yet by the chain's clock, an RPC error): look again in a minute.
      k.store.backoff(w.dealId, w.partId, head.timestamp + 60);
      log(`[toman-keeper] ${tag}: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
    }
  }
  return { sent };
}

/** The real chain for the keeper: reads through `client`, sends from `wallet` (the keeper's own key). */
export function viemKeeperChain(client: PublicClient, wallet: WalletClient, address: `0x${string}`): KeeperChain & { relayNotReceived: NotReceivedRelay } {
  const read = <T>(functionName: string, args: readonly unknown[]) =>
    client.readContract({ address, abi: tomanEscrowAbi, functionName, args } as never) as Promise<T>;
  // One transaction at a time: the keeper's pass and a relayed answer share the key's nonce.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(f: () => Promise<T>): Promise<T> => {
    const r = last.then(f, f);
    last = r.catch(() => {});
    return r;
  };
  const mined = async (functionName: string, hash: Hex) => {
    const r = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (r.status !== "success") throw new Error(`${functionName} reverted`);
  };
  const write = (functionName: string, args: readonly unknown[]) =>
    inTurn(async () => {
      const call = { address, abi: tomanEscrowAbi, functionName, args, account: wallet.account! };
      let hash: Hex;
      try {
        const gas = (await client.estimateContractGas(call as never)) + (functionName === "drawJudges" ? 0n : PAYOUT_ROOM);
        hash = await wallet.writeContract({ ...call, gas, chain: wallet.chain } as never);
      } catch (e) {
        throw new NotSent((e as Error).message);
      }
      await mined(functionName, hash);
    });
  const OPENED = parseAbiItem(
    "event DealOpened(uint256 indexed id, address indexed owner, address indexed sarraf, address customer, uint256 trancheId, uint256 amount, uint64 payBy, bool customerPays, address floatRep)",
  );
  const DISPUTED = parseAbiItem("event Disputed(uint256 indexed id, uint256 partId, address indexed by, uint8 reason, uint64 drawBlock)");
  const REFUSED = parseAbiItem("event JudgeRefused(uint256 indexed id, uint256 partId, address indexed by, address refused, uint64 drawBlock)");
  const ADDED = parseAbiItem("event PartAdded(uint256 indexed id, uint256 partId, uint256 amount, address who, bool toWho)");
  return {
    async head() {
      const b = await client.getBlock({ blockTag: "latest" });
      return { number: b.number, timestamp: Number(b.timestamp) };
    },
    async touched(fromBlock, toBlock) {
      const [o, a, d, r] = await Promise.all([
        client.getLogs({ address, event: OPENED, fromBlock, toBlock }),
        client.getLogs({ address, event: ADDED, fromBlock, toBlock }),
        client.getLogs({ address, event: DISPUTED, fromBlock, toBlock }),
        client.getLogs({ address, event: REFUSED, fromBlock, toBlock }),
      ]);
      return [
        ...o.map((l) => ({ dealId: l.args.id as bigint, partId: null })),
        ...[...a, ...d, ...r].map((l) => ({ dealId: l.args.id as bigint, partId: Number(l.args.partId) })),
      ];
    },
    partCount: async (id) => Number(await read<bigint>("partCount", [id])),
    async part(id, partId) {
      const [p, due] = await Promise.all([
        read<{ state: number; drawBlock: bigint; judge1: string; amount: bigint }>("partOf", [id, BigInt(partId)]),
        read<bigint>("dueAt", [id, BigInt(partId)]),
      ]);
      return { state: STATES[Number(p.state)] ?? "closed", drawBlock: p.drawBlock, judge1: lc(p.judge1), due: Number(due), amount: p.amount };
    },
    async deal(id) {
      const d = await read<{ open: bigint; confirmed: bigint }>("dealOf", [id]);
      return { open: Number(d.open), confirmed: Number(d.confirmed) };
    },
    send: write,
    relayNotReceived: (dealId, partId, reason, signature) =>
      inTurn(async () => {
        const call = { address, abi: tomanEscrowAbi, functionName: "disputeBySignature", args: [dealId, BigInt(partId), reason, signature], account: wallet.account!, gas: RELAY_GAS };
        let hash: Hex;
        try {
          // Tried first with the same gas: an answer the escrow refuses costs nothing.
          await client.simulateContract(call as never);
          const [balance, price] = await Promise.all([client.getBalance({ address: wallet.account!.address }), client.getGasPrice()]);
          if (balance < (RELAY_GAS + KEEPER_RESERVE_GAS) * price) throw new Error("the keeper's balance is kept for its own steps");
          hash = await wallet.writeContract({ ...call, chain: wallet.chain } as never);
        } catch (e) {
          throw new NotSent((e as Error).message);
        }
        await mined("disputeBySignature", hash);
      }),
  };
}
