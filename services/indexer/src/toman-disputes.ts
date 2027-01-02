/**
 * Disputes on a toman part (stage 5): the records behind the dispute routes
 * (toman-dispute-routes.ts) and the evidence file (toman-evidence-pdf.ts).
 *
 * The escrow is the truth: who the sides are, the state, the judges, the
 * deadlines and every fingerprint come from TomanEscrow (its views and its
 * events). The server keeps only what the chain never holds, encrypted with
 * TOMAN_DATA_KEY: the evidence files and notes, the judge's written reason,
 * and the split signatures one side shared with the other. A record here is
 * an index for lists ("my disputes", "disputes to judge"); every view reads
 * the chain again.
 *
 * Fingerprints (each accepted once in the whole escrow, like receipts):
 *   image  keccak256(bytes)                              (as a receipt)
 *   note   keccak256("dovizir-note|<deal>|<part>|" + text)
 *   reason keccak256("dovizir-reason|<deal>|<part>|<toPayee>|" + text)
 * A note or reason is bound to its deal and part (the same words may be
 * written in another dispute), and a reason to the division it explains.
 */
import { randomBytes } from "node:crypto";
import { decodeEventLog, keccak256, pad, toHex, type Hex, type PublicClient } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import type { DB } from "./db.js";
import { open, seal, type DataKey } from "./toman-crypto.js";
import type { PartState } from "./toman-escrow-chain.js";
import { getSale, receiptCode, receiptImage, receiptOf, saleByEscrowId } from "./toman-sales.js";
import { purchaseByEscrowId, purchaseReceiptCode, purchaseReceiptImage, purchaseReceipts } from "./toman-purchases.js";
import { getPart, orderByEscrowId, partReceipt, partReceiptImage } from "./toman-orders.js";
import { receiptHashOf } from "./toman-sales.js";
import { plainHash } from "./toman-evidence-use.js";

const STATES: PartState[] = ["waiting", "sent", "confirmed", "disputed", "undecided", "closed"];
export const ZERO = "0x0000000000000000000000000000000000000000";
const lc = (a: string) => a.toLowerCase();
type Row = Record<string, unknown>;

/** The escrow's fixed windows (TomanEscrow constants). */
export const EVIDENCE_WINDOW = 24 * 3600;
export const JUDGE_WINDOW = 3 * 86_400;
export const MAX_NOTE = 2000;
export const MIN_REASON = 10;

// ===================================================================== the chain

export interface ChainPart {
  amount: bigint;
  toPayee: bigint;
  payer: string;
  confirmer: string;
  payee: string;
  state: PartState;
  since: number;
  /** When `settle` may next act on it (0: never); paused time is in it. */
  due: number;
  /**
   * While sent: silence until `due` releases the hawala (else it opens a
   * dispute). Still set once confirmed: nobody answered, silence counted it.
   */
  silenceReleases: boolean;
  disputedAt: number;
  reason: number;
  drawBlock: bigint;
  judge1: string;
  judge2: string;
  refusedByPayer: string;
  refusedByConfirmer: string;
  /** Who may decide now (zero: nobody). */
  judgeNow: string;
}

/** Nobody has answered it: it waits for an answer, or silence counted it as received and it is not paid out yet. */
export const unanswered = (p: Pick<ChainPart, "state" | "silenceReleases">) => p.state === "sent" || (p.state === "confirmed" && p.silenceReleases);

export interface ChainDeal {
  owner: string;
  sarraf: string;
  customer: string;
  custSarraf: string;
  customerPays: boolean;
  fromFloat: boolean;
  floatRep: string;
  parts: number;
}

/** One escrow event of a deal, decoded, with its block's time. */
export interface EscrowLog {
  name: string;
  args: Record<string, unknown>;
  block: number;
  logIndex: number;
  time: number;
  /** Groups the events of one transaction (never shown: members see no transaction). */
  tx: string;
}

export interface DisputeChain {
  address: string;
  chainId: number;
  head(): Promise<{ number: bigint; timestamp: number }>;
  part(dealId: bigint, partId: number): Promise<ChainPart>;
  deal(dealId: bigint): Promise<ChainDeal>;
  /** Every event of this deal since `fromBlock`, in chain order. */
  logs(dealId: bigint, fromBlock: number): Promise<EscrowLog[]>;
  /** Disputed events in fromBlock..min(head, fromBlock + page − 1), and the next block to scan. */
  disputedFrom(fromBlock: bigint): Promise<{ hits: { dealId: bigint; partId: number }[]; next: bigint }>;
  isJudging(sarraf: string): Promise<boolean>;
  poolSize(): Promise<number>;
  evidenceUsed(hash: Hex): Promise<boolean>;
  /** A transaction's input (the evidence file checks the tracking code against the one that marked a part sent). */
  txInput(hash: Hex): Promise<Hex>;
}

const LOG_PAGE = 5_000n;
const REORG_DEPTH = 12n;

export function viemDisputeChain(client: PublicClient, address: `0x${string}`, chainId: number): DisputeChain {
  const read = <T>(functionName: string, args: readonly unknown[]) =>
    client.readContract({ address, abi: tomanEscrowAbi, functionName, args } as never) as Promise<T>;
  const times = new Map<number, number>();
  const logCache = new Map<string, { to: bigint; logs: EscrowLog[] }>();
  const timeOf = async (n: number) => {
    if (!times.has(n)) times.set(n, Number((await client.getBlock({ blockNumber: BigInt(n) })).timestamp));
    if (times.size > 5000) times.clear();
    return times.get(n)!;
  };
  return {
    address: lc(address),
    chainId,
    async head() {
      const b = await client.getBlock({ blockTag: "latest" });
      return { number: b.number, timestamp: Number(b.timestamp) };
    },
    async part(dealId, partId) {
      const [p, now, due] = await Promise.all([
        read<Record<string, unknown>>("partOf", [dealId, BigInt(partId)]),
        read<string>("judgeNow", [dealId, BigInt(partId)]),
        read<bigint>("dueAt", [dealId, BigInt(partId)]),
      ]);
      return {
        amount: p.amount as bigint,
        toPayee: p.toPayee as bigint,
        payer: lc(p.payer as string),
        confirmer: lc(p.confirmer as string),
        payee: lc(p.payee as string),
        state: STATES[Number(p.state)] ?? "closed",
        since: Number(p.since),
        due: Number(due),
        silenceReleases: p.silenceReleases as boolean,
        disputedAt: Number(p.disputedAt),
        reason: Number(p.reason),
        drawBlock: p.drawBlock as bigint,
        judge1: lc(p.judge1 as string),
        judge2: lc(p.judge2 as string),
        refusedByPayer: lc(p.refusedByPayer as string),
        refusedByConfirmer: lc(p.refusedByConfirmer as string),
        judgeNow: lc(now),
      };
    },
    async deal(dealId) {
      const [d, n] = await Promise.all([read<Record<string, unknown>>("dealOf", [dealId]), read<bigint>("partCount", [dealId])]);
      return {
        owner: lc(d.owner as string),
        sarraf: lc(d.sarraf as string),
        customer: lc(d.customer as string),
        custSarraf: lc(d.custSarraf as string),
        customerPays: d.customerPays as boolean,
        fromFloat: d.fromFloat as boolean,
        floatRep: lc(d.floatRep as string),
        parts: Number(n),
      };
    },
    async logs(dealId, fromBlock) {
      // Every escrow event of a deal has the deal id as its first indexed topic.
      // Read in pages (public RPCs cap a query's block range; a dispute runs for
      // days), and keep what was read: the next call reads only the new blocks.
      const head = await client.getBlockNumber({ cacheTime: 0 });
      const key = `${dealId}|${fromBlock}`;
      const seen = logCache.get(key) ?? { to: BigInt(fromBlock) - 1n, logs: [] as EscrowLog[] };
      const fresh: EscrowLog[] = [];
      for (let from = seen.to + 1n; from <= head; from += LOG_PAGE) {
        const to = from + LOG_PAGE - 1n < head ? from + LOG_PAGE - 1n : head;
        const raw = (await client.request({
          method: "eth_getLogs",
          params: [{ address, fromBlock: toHex(from), toBlock: toHex(to), topics: [null, pad(toHex(dealId), { size: 32 })] }],
        } as never)) as { data: Hex; topics: Hex[]; blockNumber: Hex; logIndex: Hex; transactionHash: Hex }[];
        for (const l of raw) {
          let ev: { eventName: string; args: Record<string, unknown> };
          try {
            ev = decodeEventLog({ abi: tomanEscrowAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as never;
          } catch {
            continue;
          }
          if (!["DealOpened", "PartAdded", "PartStatus", "Evidence", "Disputed", "JudgesDrawn", "JudgeRefused", "DealPaid", "ReceivedBySilence", "PartClosed", "PayerAssigned"].includes(ev.eventName)) continue;
          if (ev.args.id !== dealId) continue;
          const block = Number(BigInt(l.blockNumber));
          fresh.push({ name: ev.eventName, args: ev.args, block, logIndex: Number(BigInt(l.logIndex)), time: await timeOf(block), tx: l.transactionHash });
        }
      }
      // A reorg could drop the last blocks: keep only what is a few blocks deep.
      const floor = BigInt(fromBlock) - 1n;
      const safe = head > REORG_DEPTH + floor ? head - REORG_DEPTH : floor;
      const all = [...seen.logs, ...fresh].sort((x, y) => x.block - y.block || x.logIndex - y.logIndex);
      if (logCache.size > 2000) logCache.clear();
      logCache.set(key, { to: safe, logs: all.filter((l) => BigInt(l.block) <= safe) });
      // Blocks after `safe` are read again next time; this answer has them all.
      return all;
    },
    async disputedFrom(fromBlock) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (fromBlock > head) return { hits: [], next: fromBlock };
      const to = fromBlock + 4_999n < head ? fromBlock + 4_999n : head;
      const logs = await client.getLogs({
        address,
        event: { type: "event", name: "Disputed", inputs: [
          { name: "id", type: "uint256", indexed: true },
          { name: "partId", type: "uint256", indexed: false },
          { name: "by", type: "address", indexed: true },
          { name: "reason", type: "uint8", indexed: false },
          { name: "drawBlock", type: "uint64", indexed: false },
        ] },
        fromBlock,
        toBlock: to,
      });
      return { hits: logs.map((l) => ({ dealId: l.args.id as bigint, partId: Number(l.args.partId) })), next: to + 1n };
    },
    isJudging: (s) => read<boolean>("isJudging", [s]),
    poolSize: async () => Number(await read<bigint>("judgePoolSize", [])),
    evidenceUsed: (h) => read<boolean>("usedEvidence", [h]),
    txInput: async (hash) => (await client.getTransaction({ hash })).input,
  };
}

// ===================================================================== fingerprints

export const noteHashOf = (dealId: bigint, partId: number, text: string): Hex => keccak256(toHex(`dovizir-note|${dealId}|${partId}|${text}`));
export const reasonHashOf = (dealId: bigint, partId: number, toPayee: bigint, text: string): Hex =>
  keccak256(toHex(`dovizir-reason|${dealId}|${partId}|${toPayee}|${text}`));

// ===================================================================== records

export function initDisputeSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_disputes (
      escrow_id   TEXT NOT NULL,
      part        INTEGER NOT NULL,
      flow        INTEGER NOT NULL,
      deal_ref    TEXT NOT NULL,      -- toman_deals.id (the sale, purchase or order)
      payer       TEXT NOT NULL,
      confirmer   TEXT NOT NULL,
      sarraf      TEXT NOT NULL,
      judge1      TEXT NOT NULL DEFAULT '',
      judge2      TEXT NOT NULL DEFAULT '',
      state       TEXT NOT NULL,
      disputed_at INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (escrow_id, part)
    );
    CREATE INDEX IF NOT EXISTS toman_disputes_payer ON toman_disputes (payer);
    CREATE INDEX IF NOT EXISTS toman_disputes_confirmer ON toman_disputes (confirmer);
    CREATE INDEX IF NOT EXISTS toman_disputes_j1 ON toman_disputes (judge1);
    CREATE INDEX IF NOT EXISTS toman_disputes_j2 ON toman_disputes (judge2);
    CREATE TABLE IF NOT EXISTS toman_dispute_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), block TEXT NOT NULL);
    -- Disputes the scan saw but could not record yet (an RPC error, a deal not linked yet): retried, never lost.
    -- "Not received" answers the keeper's key sent, per account (RELAYS_PER_DAY).
    CREATE TABLE IF NOT EXISTS toman_relays (id INTEGER PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL, known INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS toman_dispute_pending (escrow_id TEXT NOT NULL, part INTEGER NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (escrow_id, part));
    -- Evidence one side added (or is about to add). Image or note encrypted; the hash is what goes on chain.
    CREATE TABLE IF NOT EXISTS toman_evidence (
      id         TEXT PRIMARY KEY,
      escrow_id  TEXT NOT NULL,
      part       INTEGER NOT NULL,
      by         TEXT NOT NULL,
      kind       TEXT NOT NULL,       -- 'image' | 'note'
      mime       TEXT,
      blob       TEXT,                -- AES-GCM (base64 image or the note); AAD "evidence|<id>"; NULL once purged
      hash       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS toman_evidence_part ON toman_evidence (escrow_id, part);
    -- The judge's written reason: its fingerprint is the decision's record on chain.
    CREATE TABLE IF NOT EXISTS toman_judge_reasons (
      hash       TEXT PRIMARY KEY,
      escrow_id  TEXT NOT NULL,
      part       INTEGER NOT NULL,
      judge      TEXT NOT NULL,
      to_payee   TEXT NOT NULL,
      blob       TEXT,                -- AES-GCM text; AAD "reason|<hash>"
      created_at INTEGER NOT NULL
    );
    -- A split one side signed and shared (the other submits it with its own signature empty).
    CREATE TABLE IF NOT EXISTS toman_split_offers (
      escrow_id  TEXT NOT NULL,
      part       INTEGER NOT NULL,
      by         TEXT NOT NULL,
      to_payee   TEXT NOT NULL,
      signature  TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (escrow_id, part, by)
    );
  `);
  const cols = db.prepare("PRAGMA table_info(toman_relays)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "known")) db.exec("ALTER TABLE toman_relays ADD COLUMN known INTEGER NOT NULL DEFAULT 1");
}

export interface DisputeRecord {
  escrowId: bigint;
  part: number;
  flow: 1 | 2 | 3 | 4;
  dealRef: string;
  payer: string;
  confirmer: string;
  sarraf: string;
  judge1: string;
  judge2: string;
  state: PartState;
  disputedAt: number;
  updatedAt: number;
}

const rowToRecord = (x: Row): DisputeRecord => ({
  escrowId: BigInt(x.escrow_id as string),
  part: x.part as number,
  flow: x.flow as 1 | 2 | 3 | 4,
  dealRef: x.deal_ref as string,
  payer: x.payer as string,
  confirmer: x.confirmer as string,
  sarraf: x.sarraf as string,
  judge1: x.judge1 as string,
  judge2: x.judge2 as string,
  state: x.state as PartState,
  disputedAt: x.disputed_at as number,
  updatedAt: x.updated_at as number,
});

export function getDispute(db: DB, escrowId: bigint, part: number): DisputeRecord | undefined {
  const x = db.prepare("SELECT * FROM toman_disputes WHERE escrow_id = ? AND part = ?").get(escrowId.toString(), part) as Row | undefined;
  return x && rowToRecord(x);
}

/** Disputes `who` is a side of, or judges now (judge1 / judge2), newest first. */
export function disputesOf(db: DB, who: string, limit = 50): DisputeRecord[] {
  const w = lc(who);
  return (
    db
      .prepare("SELECT * FROM toman_disputes WHERE payer = ? OR confirmer = ? OR judge1 = ? OR judge2 = ? OR sarraf = ? ORDER BY disputed_at DESC, escrow_id, part LIMIT ?")
      .all(w, w, w, w, w, limit) as Row[]
  ).map(rowToRecord);
}

export function openDisputes(db: DB): DisputeRecord[] {
  return (db.prepare("SELECT * FROM toman_disputes WHERE state <> 'closed' AND state <> 'confirmed'").all() as Row[]).map(rowToRecord);
}

export function upsertDispute(db: DB, r: DisputeRecord): void {
  db.prepare(
    `INSERT INTO toman_disputes (escrow_id, part, flow, deal_ref, payer, confirmer, sarraf, judge1, judge2, state, disputed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(escrow_id, part) DO UPDATE SET payer = excluded.payer, confirmer = excluded.confirmer, judge1 = excluded.judge1,
       judge2 = excluded.judge2, state = excluded.state, disputed_at = excluded.disputed_at, updated_at = excluded.updated_at`,
  ).run(r.escrowId.toString(), r.part, r.flow, r.dealRef, r.payer, r.confirmer, r.sarraf, r.judge1, r.judge2, r.state, r.disputedAt, r.updatedAt);
}

export function disputeCursor(db: DB): bigint | null {
  const x = db.prepare("SELECT block FROM toman_dispute_cursor WHERE id = 1").get() as { block: string } | undefined;
  return x ? BigInt(x.block) : null;
}
export function setDisputeCursor(db: DB, b: bigint): void {
  db.prepare("INSERT INTO toman_dispute_cursor (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block").run(b.toString());
}

export function pendDispute(db: DB, dealId: bigint, partId: number, at: number): void {
  db.prepare("INSERT INTO toman_dispute_pending (escrow_id, part, since) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(dealId.toString(), partId, at);
}
export function pendingDisputes(db: DB): { dealId: bigint; partId: number; since: number }[] {
  return (db.prepare("SELECT escrow_id, part, since FROM toman_dispute_pending ORDER BY since LIMIT 200").all() as { escrow_id: string; part: number; since: number }[]).map((r) => ({
    dealId: BigInt(r.escrow_id),
    partId: r.part,
    since: r.since,
  }));
}
export function unpendDispute(db: DB, dealId: bigint, partId: number): void {
  db.prepare("DELETE FROM toman_dispute_pending WHERE escrow_id = ? AND part = ?").run(dealId.toString(), partId);
}

// ------------------------------------------------------------------ evidence

export interface EvidenceRow {
  id: string;
  escrowId: bigint;
  part: number;
  by: string;
  kind: "image" | "note";
  mime: string | null;
  hash: string;
  createdAt: number;
  purged: boolean;
}

const evAad = (id: string) => `evidence|${id}`;
const rowToEvidence = (x: Row): EvidenceRow => ({
  id: x.id as string,
  escrowId: BigInt(x.escrow_id as string),
  part: x.part as number,
  by: x.by as string,
  kind: x.kind as "image" | "note",
  mime: (x.mime as string | null) ?? null,
  hash: x.hash as string,
  createdAt: x.created_at as number,
  purged: x.blob === null,
});

/** A fingerprint the server already holds anywhere (a receipt of any flow, a handover, other evidence). */
export function fingerprintTaken(db: DB, hash: string): boolean {
  if (db.prepare("SELECT 1 FROM toman_evidence WHERE hash = ?").get(hash)) return true;
  if (db.prepare("SELECT 1 FROM toman_judge_reasons WHERE hash = ?").get(hash)) return true;
  for (const t of ["toman_receipts", "toman_purchase_receipts", "toman_handovers", "toman_order_receipts"]) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)) continue;
    // Also one held aside (toman-purchases.ts): its record's name and ":" stand before it.
    if (db.prepare(`SELECT 1 FROM ${t} WHERE receipt_hash = ? OR code_hash = ? OR receipt_hash LIKE ? OR code_hash LIKE ?`).get(hash, hash, `%:${hash}`, `%:${hash}`)) return true;
  }
  return false;
}

export function storeEvidence(
  db: DB,
  key: DataKey | null,
  e: { escrowId: bigint; part: number; by: string; image?: { mime: string; bytes: Buffer }; text?: string },
  now: number,
): { ok: true; row: EvidenceRow } | { ok: false } {
  const id = randomBytes(9).toString("base64url");
  const hash = e.image ? receiptHashOf(e.image.bytes) : noteHashOf(e.escrowId, e.part, e.text!);
  const blob = e.image ? seal(key, e.image.bytes.toString("base64"), evAad(id)) : seal(key, e.text!, evAad(id));
  return db.transaction(() => {
    if (fingerprintTaken(db, hash)) return { ok: false as const };
    db.prepare("INSERT INTO toman_evidence (id, escrow_id, part, by, kind, mime, blob, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      id,
      e.escrowId.toString(),
      e.part,
      lc(e.by),
      e.image ? "image" : "note",
      e.image?.mime ?? null,
      blob,
      hash,
      now,
    );
    return { ok: true as const, row: evidenceById(db, id)! };
  })();
}

export function evidenceById(db: DB, id: string): EvidenceRow | undefined {
  const x = db.prepare("SELECT * FROM toman_evidence WHERE id = ?").get(id) as Row | undefined;
  return x && rowToEvidence(x);
}

export function evidenceOfPart(db: DB, escrowId: bigint, part: number): EvidenceRow[] {
  return (db.prepare("SELECT * FROM toman_evidence WHERE escrow_id = ? AND part = ? ORDER BY created_at, id").all(escrowId.toString(), part) as Row[]).map(rowToEvidence);
}

/** The file (image bytes) or the note's text, decrypted; null if purged or it does not open. */
export function evidenceContent(db: DB, key: DataKey | null, id: string): { kind: "image"; mime: string; bytes: Buffer } | { kind: "note"; text: string } | null {
  const x = db.prepare("SELECT kind, mime, blob FROM toman_evidence WHERE id = ?").get(id) as { kind: string; mime: string | null; blob: string | null } | undefined;
  if (!x?.blob) return null;
  const plain = open(key, x.blob, evAad(id));
  if (plain === null) return null;
  return x.kind === "image" ? { kind: "image", mime: x.mime ?? "application/octet-stream", bytes: Buffer.from(plain, "base64") } : { kind: "note", text: plain };
}

// ------------------------------------------------------------------ the judge's reason

export function storeReason(db: DB, key: DataKey | null, r: { escrowId: bigint; part: number; judge: string; toPayee: bigint; text: string }, now: number): Hex {
  const hash = reasonHashOf(r.escrowId, r.part, r.toPayee, r.text);
  db.prepare(
    "INSERT INTO toman_judge_reasons (hash, escrow_id, part, judge, to_payee, blob, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING",
  ).run(hash, r.escrowId.toString(), r.part, lc(r.judge), r.toPayee.toString(), seal(key, r.text, `reason|${hash}`), now);
  return hash;
}

export function reasonByHash(db: DB, key: DataKey | null, hash: string): { judge: string; toPayee: bigint; text: string | null; escrowId: bigint; part: number } | null {
  const x = db.prepare("SELECT * FROM toman_judge_reasons WHERE hash = ?").get(lc(hash)) as Row | undefined;
  if (!x) return null;
  return {
    judge: x.judge as string,
    toPayee: BigInt(x.to_payee as string),
    text: x.blob ? open(key, x.blob as string, `reason|${x.hash as string}`) : null,
    escrowId: BigInt(x.escrow_id as string),
    part: x.part as number,
  };
}

// ------------------------------------------------------------------ split offers

export interface SplitOffer {
  by: string;
  toPayee: bigint;
  signature: string;
  createdAt: number;
}

export function putSplitOffer(db: DB, escrowId: bigint, part: number, o: SplitOffer): void {
  db.prepare(
    `INSERT INTO toman_split_offers (escrow_id, part, by, to_payee, signature, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(escrow_id, part, by) DO UPDATE SET to_payee = excluded.to_payee, signature = excluded.signature, created_at = excluded.created_at`,
  ).run(escrowId.toString(), part, lc(o.by), o.toPayee.toString(), o.signature, o.createdAt);
}

export function splitOffers(db: DB, escrowId: bigint, part: number): SplitOffer[] {
  return (db.prepare("SELECT * FROM toman_split_offers WHERE escrow_id = ? AND part = ? ORDER BY created_at").all(escrowId.toString(), part) as Row[]).map((x) => ({
    by: x.by as string,
    toPayee: BigInt(x.to_payee as string),
    signature: x.signature as string,
    createdAt: x.created_at as number,
  }));
}

// ===================================================================== which deal

export interface PartReceipt {
  /** Who attached it: the payer of the toman, or the representative sending a wrong transfer back (flow 2). */
  by: "customer" | "representative";
  mime: string | null;
  bytes: Buffer | null;
  receiptHash: string | null;
  codeLabel: string | null;
  code: string | null;
  codeHash: string | null;
  at: number;
}

export interface DealContext {
  flow: 1 | 2 | 3 | 4;
  /** toman_deals.id: the sale, purchase or order. */
  ref: string;
  customer: string;
  sarraf: string;
  rate: bigint;
  usdt: bigint;
  toman: bigint;
  method: string | null;
  openedAt: number;
  escrowBlock: number;
  /** The toman of one part (null: not known). */
  partToman(partId: number, amount: bigint): bigint | null;
  receipts(partId: number): PartReceipt[];
}

/** The server's deal behind an escrow deal (a flow 1 sale, a flow 2 purchase, a large order), or null. */
export function dealContext(db: DB, key: DataKey | null, escrowId: bigint): DealContext | null {
  const s = saleByEscrowId(db, escrowId);
  if (s && s.escrowBlock !== null) {
    return {
      flow: 1,
      ref: s.id,
      customer: s.customer,
      sarraf: s.sarraf,
      rate: s.rate,
      usdt: s.usdt,
      toman: s.toman,
      method: s.method,
      openedAt: s.createdAt,
      escrowBlock: s.escrowBlock,
      partToman: (partId, amount) => {
        const p = getSale(db, s.id)?.parts.find((x) => x.id === partId);
        if (!p) return null;
        const both = s.parts.length > 1;
        if (both) return p.toRep ? s.ownToman : s.sarrafToman;
        const usdt = amount > 0n ? amount : BigInt(p.usdt); // the list has no chain read: the part's own amount
        return s.usdt > 0n ? (s.toman * usdt) / s.usdt : null;
      },
      receipts: () => {
        const r = receiptOf(db, s.id);
        if (!r) return [];
        const img = key ? receiptImage(db, key, s.id) : null;
        const at = (db.prepare("SELECT created_at FROM toman_receipts WHERE sale = ?").get(s.id) as { created_at: number } | undefined)?.created_at ?? 0;
        return [{ by: "representative", mime: r.mime, bytes: img?.bytes ?? null, receiptHash: r.receiptHash, codeLabel: r.codeLabel, code: key ? receiptCode(db, key, s.id) : null, codeHash: r.codeHash, at }];
      },
    };
  }
  const p = purchaseByEscrowId(db, escrowId);
  if (p && p.escrowBlock !== null && p.sarraf) {
    return {
      flow: 2,
      ref: p.id,
      customer: p.customer,
      sarraf: p.sarraf,
      rate: p.rate,
      usdt: p.usdt,
      toman: p.toman,
      method: p.way === "transfer" ? (p.transferBy ?? "transfer") : p.way,
      openedAt: p.createdAt,
      escrowBlock: p.escrowBlock,
      partToman: () => p.toman,
      receipts: () =>
        purchaseReceipts(db, p.id).map((r) => {
          const img = key && r.hasImage ? purchaseReceiptImage(db, key, p.id, r.by) : null;
          const at = (db.prepare("SELECT created_at FROM toman_purchase_receipts WHERE purchase = ? AND by = ?").get(p.id, r.by) as { created_at: number } | undefined)?.created_at ?? 0;
          return {
            by: r.by === "customer" ? ("customer" as const) : ("representative" as const),
            mime: img?.mime ?? null,
            bytes: img?.bytes ?? null,
            receiptHash: r.receiptHash,
            codeLabel: r.codeLabel,
            code: key && r.codeHash ? purchaseReceiptCode(db, key, p.id, r.by) : null,
            codeHash: r.codeHash,
            at,
          };
        }),
    };
  }
  const o = orderByEscrowId(db, escrowId);
  if (o && o.escrowBlock !== null) {
    return {
      flow: o.direction === "sell" ? 3 : 4,
      ref: o.id,
      customer: o.customer,
      sarraf: o.sarraf,
      rate: o.rate ?? 0n,
      usdt: o.usdt,
      toman: o.toman ?? 0n,
      method: null,
      openedAt: o.createdAt,
      escrowBlock: o.escrowBlock,
      partToman: (partId) => getPart(db, o.id, partId)?.toman ?? null,
      receipts: (partId) => {
        const r = partReceipt(db, key, o.id, partId);
        if (!r) return [];
        const x = db.prepare("SELECT receipt_hash, code_hash, created_at FROM toman_order_receipts WHERE order_id = ? AND idx = ?").get(o.id, partId) as
          | { receipt_hash: string; code_hash: string; created_at: number }
          | undefined;
        const img = key && r.hasImage ? partReceiptImage(db, key, o.id, partId) : null;
        return [
          {
            by: o.direction === "sell" ? "representative" : "customer",
            mime: img?.mime ?? null,
            bytes: img?.bytes ?? null,
            receiptHash: plainHash(x?.receipt_hash),
            codeLabel: r.codeLabel,
            code: r.code || null,
            codeHash: plainHash(x?.code_hash),
            at: x?.created_at ?? 0,
          },
        ];
      },
    };
  }
  return null;
}

/** Ended deals' evidence and reasons lose their files `receiptMonths` after the deal ended (a deal in dispute has not ended). */
export function purgeEvidence(db: DB, before: number): number {
  const ended = (ref: string) =>
    `SELECT d.escrow_id, d.part FROM toman_disputes d JOIN toman_deals t ON t.id = d.deal_ref WHERE t.status IN ('ended','cancelled') AND t.ended_at <= ? ${ref}`;
  const a = db
    .prepare(`UPDATE toman_evidence SET blob = NULL WHERE blob IS NOT NULL AND (escrow_id, part) IN (${ended("")})`)
    .run(before).changes;
  const b = db
    .prepare(`UPDATE toman_judge_reasons SET blob = NULL WHERE blob IS NOT NULL AND (escrow_id, part) IN (${ended("")})`)
    .run(before).changes;
  return a + b;
}
