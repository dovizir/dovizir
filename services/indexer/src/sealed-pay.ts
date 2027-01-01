/**
 * Sealed payments (SealedPay.sol): a payer names a @handle and never receives
 * the account behind it.
 *
 *   POST /pay/seal { q, ref, id, amount }  → { seal, payBy }   (directory-routes.ts)
 *
 * The recipient and the random salt stay in this database; the answer is a
 * hash. Once the contract reports the payment as made, {SealKeeper} opens it
 * (the contract pays the sealed account) or, when that account would refuse
 * the money, sends it back WITHOUT publishing who it was for.
 *
 * Everything the keeper does is decided from the contract's state, not from
 * memory: after a crash it continues where it stopped. If this server never
 * returns, the contract lets anyone send the money back after ten minutes.
 *
 * The opener's key cannot move money anywhere but to the sealed account or back
 * to the payer. A dishonest server could seal the wrong account, though; the
 * payer's phone has no way to see that.
 */
import { createHmac, randomBytes } from "node:crypto";
import { SEAL_DELIVERED, SEAL_RETURNED, sealKeyOf, sealOf } from "@dovizir/sdk";
import type { DB } from "./db.js";

type Hex = `0x${string}`;
const lc = (a: string) => a.toLowerCase();

/** Payments through a seal per payer and day; the router sponsors twice the paymaster's daily ops in steps. */
export const SEALS_PER_DAY = 30;
/** Seals one payer may ask for per day. Most that are never paid are a prompt the person closed. */
export const SEALS_ASKED_PER_DAY = 100;
/** The app pays right after asking; a seal older than this is not meant to be paid. */
export const SEAL_PAY_WITHIN_S = 15 * 60;
/** An unpaid seal is kept (and its state looked at, rarely) this long. */
const UNPAID_KEEP_S = 2 * 3600;
const ENDED_KEEP_S = 7 * 86_400;
/** Nothing is opened this close to the deadline: an opening that arrives too
 *  late would publish the recipient and pay nobody. */
export const OPEN_MARGIN_S = 120;

export function initSealedPaySchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS server_secrets (
      name  TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sealed_payments (
      seal       TEXT PRIMARY KEY,
      pay_key    TEXT NOT NULL,      -- SealedPay.keyOf
      payer      TEXT NOT NULL,
      tranche    TEXT NOT NULL,
      amount     TEXT NOT NULL,
      recipient  TEXT,               -- erased when the payment ends
      salt       TEXT,               -- erased when the payment ends
      created_at INTEGER NOT NULL,
      paid       INTEGER NOT NULL DEFAULT 0,
      outcome    TEXT,               -- delivered | returned | expired
      ended_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS sealed_payments_live ON sealed_payments (created_at) WHERE outcome IS NULL;
    CREATE INDEX IF NOT EXISTS sealed_payments_by_payer ON sealed_payments (payer, created_at);
  `);
}

// ------------------------------------------------- what a payer may know

/** A random key made on first use and kept with the handles it protects. */
export function serverSecret(db: DB, name: string): string {
  db.prepare(`INSERT OR IGNORE INTO server_secrets (name, value) VALUES (?, ?)`).run(name, randomBytes(32).toString("hex"));
  return (db.prepare(`SELECT value FROM server_secrets WHERE name = ?`).get(name) as { value: string }).value;
}

const mac = (db: DB, ...parts: string[]) =>
  createHmac("sha256", serverSecret(db, "sealed-pay")).update(parts.join("|")).digest("hex");

/** Names a recipient to ONE payer: the same account gives the same ref, so the
 *  payer's phone can tell "paid before" from "moved". Two payers comparing
 *  theirs learn nothing, and it cannot be checked against an address. */
export function recipientRef(db: DB, payer: string, recipient: string): string {
  return mac(db, "ref", lc(payer), lc(recipient)).slice(0, 32);
}

/**
 * The six digits payer and payee compare. Keyed: a public function of the
 * address would let a payer find the account on chain by trying them all.
 * The price is that it comes from the server (paymentCheckCode did not).
 */
export function recipientCode(db: DB, recipient: string): string {
  return (BigInt(`0x${mac(db, "code", lc(recipient))}`) % 1_000_000n).toString().padStart(6, "0");
}

// ----------------------------------------------------------------- seals

export interface SealRow {
  seal: Hex;
  key: Hex;
  payer: Hex;
  id: bigint;
  amount: bigint;
  recipient: Hex;
  salt: Hex;
  createdAt: number;
  paid: boolean;
}

/** Makes and STORES a seal; null = this payer's daily share (of payments, or of asking) is used up. */
export function createSeal(
  db: DB,
  where: { chainId: number; contract: Hex },
  p: { payer: string; recipient: string; id: bigint; amount: bigint },
  now: number,
): Hex | null {
  const pay = { payer: lc(p.payer) as Hex, id: p.id, amount: p.amount };
  const to = lc(p.recipient) as Hex;
  const salt = `0x${randomBytes(32).toString("hex")}` as Hex;
  const seal = sealOf(where.chainId, where.contract, { ...pay, to, salt });
  return db.transaction(() => {
    const { asked, paid } = db
      .prepare(`SELECT COUNT(*) AS asked, COALESCE(SUM(paid), 0) AS paid FROM sealed_payments WHERE payer = ? AND created_at > ?`)
      .get(pay.payer, now - 86_400) as { asked: number; paid: number };
    if (paid >= SEALS_PER_DAY || asked >= SEALS_ASKED_PER_DAY) return null;
    db.prepare(
      `INSERT INTO sealed_payments (seal, pay_key, payer, tranche, amount, recipient, salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(seal, sealKeyOf(pay, seal), pay.payer, p.id.toString(), p.amount.toString(), to, salt, now);
    return seal;
  })();
}

export function liveSeals(db: DB): SealRow[] {
  const rows = db.prepare(`SELECT * FROM sealed_payments WHERE outcome IS NULL ORDER BY created_at, rowid`).all() as Record<string, never>[];
  return rows.map((r) => ({
    seal: r.seal, key: r.pay_key, payer: r.payer, id: BigInt(r.tranche), amount: BigInt(r.amount),
    recipient: r.recipient, salt: r.salt, createdAt: r.created_at, paid: r.paid === 1,
  }));
}

/** Done: who it was for and the salt are not kept. */
function endSeal(db: DB, seal: string, outcome: "delivered" | "returned" | "expired", now: number): void {
  db.prepare(`UPDATE sealed_payments SET outcome = ?, ended_at = ?, recipient = NULL, salt = NULL WHERE seal = ?`).run(outcome, now, seal);
}

// ---------------------------------------------------------------- opener

/** The account the contract lets open (and lets a sarraf pay for), and the one this server sends from. */
export interface Openers {
  named: string;
  ours: string;
}
const OPENER_KNOWN_MS = 60_000;
const OPENER_RETRY_MS = 2_000;

/**
 * May seals be handed out? Only while the two are the same: what nobody opens
 * only comes back, ten minutes later. Asked when the server starts, then when
 * somebody pays, at most once a minute. Not before the chain has answered once;
 * when it does not answer later, its last answer stands.
 */
export function openerCheck(
  read: () => Promise<Openers>,
  o: { ms?: () => number; log?: (m: string) => void } = {},
): () => Promise<boolean> {
  const ms = o.ms ?? Date.now;
  let same: boolean | null = null;
  let until = 0;
  return async () => {
    if (ms() < until) return same === true;
    try {
      const { named, ours } = await read();
      const now = lc(named) === lc(ours);
      if (now !== same)
        o.log?.(now
          ? `[sealed-pay] on, opening from ${ours}`
          : `[sealed-pay] OFF: the contract's opener is ${named} and this server's account is ${ours} (SealedPay.setOpener, or the right SEAL_OPENER_KEY)`);
      same = now;
      until = ms() + OPENER_KNOWN_MS;
    } catch (e) {
      until = ms() + OPENER_RETRY_MS;
      if (same === null) o.log?.(`[sealed-pay] off until the chain names the opener: ${namesOf(e)}`);
    }
    return same === true;
  };
}

// ---------------------------------------------------------------- keeper

/** yes / no = the chain said so; unknown = we could not ask. */
export type Answer = "yes" | "no" | "unknown";

export interface SealChain {
  /** SealedPay.statesOf, and the time and number of the block it was read at.
   *  The two questions below are asked about that same block: an RPC address
   *  may have several nodes behind it, and one of them may not have the payment yet. */
  states(keys: Hex[]): Promise<{ states: bigint[]; time: number; block: bigint }>;
  /** Would the sealed account take the money? */
  accepts(row: SealRow, block: bigint): Promise<Answer>;
  /** Would this call go through (not while paused, for one)? */
  works(step: SealStep, row: SealRow, block: bigint): Promise<Answer>;
  /** Hand it to the bundler. Resolves once accepted, not once included. */
  send(step: SealStep, row: SealRow, lane: number): Promise<void>;
}
export type SealStep = "open" | "refund";

/** Parallel nonce lanes of the opener; the bundler guard allows four in flight. */
const LANES = 4;
const IN_FLIGHT_MS = 15_000;
const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const CHUNK = 200;

/** The names of an error and its causes: their messages quote addresses and calldata. */
function namesOf(e: unknown): string {
  const names: string[] = [];
  for (let x = e as { name?: string; cause?: unknown } | undefined; x && names.length < 5; x = x.cause as typeof x) names.push(x.name ?? "Error");
  return names.join(" < ");
}

export class SealKeeper {
  /** lane → what it is carrying, until when we wait for it. */
  private lanes = new Map<number, { seal: string; until: number }>();
  private waits = new Map<string, { tries: number; at: number }>();
  private busy = false;
  private idleCheckAt = 0;

  constructor(
    private readonly d: { db: DB; chain: SealChain; now?: () => number; ms?: () => number; log?: (m: string) => void },
  ) {}

  private ms = () => (this.d.ms ?? Date.now)();
  private now = () => (this.d.now ?? (() => Math.floor(Date.now() / 1000)))();

  /** Called every second. Asks the chain only while somebody may be waiting. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.pass();
    } catch (e) {
      this.d.log?.(`[sealed-pay] ${namesOf(e)}`);
    } finally {
      this.busy = false;
    }
  }

  private async pass(): Promise<void> {
    const { db, chain } = this.d;
    const now = this.now();
    let rows = liveSeals(db);
    // A payment nobody can take for an hour (paused, a full account) is looked at once a minute.
    const warm = (r: SealRow) => now - r.createdAt < (r.paid ? 3600 : SEAL_PAY_WITHIN_S);
    if (this.ms() >= this.idleCheckAt) this.idleCheckAt = this.ms() + 60_000;
    else rows = rows.filter(warm);
    db.prepare(`DELETE FROM sealed_payments WHERE ended_at < ?`).run(now - ENDED_KEEP_S);
    for (let i = 0; i < rows.length; i += CHUNK) {
      const part = rows.slice(i, i + CHUNK);
      const { states, ...at } = await chain.states(part.map((r) => r.key));
      await Promise.all(part.map((r, j) => this.step(r, states[j]!, at, now)));
    }
  }

  private async step(r: SealRow, state: bigint, at: { time: number; block: bigint }, now: number): Promise<void> {
    const { db, chain } = this.d;
    if (state === 0n) {
      if (now - r.createdAt > UNPAID_KEEP_S) endSeal(db, r.seal, "expired", now);
      return;
    }
    if (state === SEAL_DELIVERED || state === SEAL_RETURNED) {
      endSeal(db, r.seal, state === SEAL_DELIVERED ? "delivered" : "returned", now);
      this.waits.delete(r.seal);
      for (const [lane, l] of this.lanes) if (l.seal === r.seal) this.lanes.delete(lane);
      return;
    }
    if (!r.paid) db.prepare(`UPDATE sealed_payments SET paid = 1 WHERE seal = ?`).run(r.seal);
    const wait = this.waits.get(r.seal);
    if (wait && this.ms() < wait.at) return;

    const lane = this.takeLane(r.seal);
    if (lane === null) return; // next second
    let sent = false;
    try {
      const step = await this.choose(r, state, at);
      if (step && (await chain.works(step, r, at.block)) === "yes") {
        await chain.send(step, r, lane);
        sent = true;
      }
    } catch (e) {
      this.d.log?.(`[sealed-pay] not sent: ${namesOf(e)}`);
    }
    if (!sent) this.lanes.delete(lane);
    const tries = (wait?.tries ?? 0) + 1;
    const pause = BACKOFF_MS[Math.min(tries, BACKOFF_MS.length) - 1]!;
    this.waits.set(r.seal, { tries, at: this.ms() + (sent ? Math.max(IN_FLIGHT_MS, pause) : pause) });
  }

  /** Open it, send it back, or (null) ask again later. */
  private async choose(r: SealRow, refundAt: bigint, at: { time: number; block: bigint }): Promise<SealStep | null> {
    if (BigInt(at.time + OPEN_MARGIN_S) >= refundAt) return "refund";
    const a = await this.d.chain.accepts(r, at.block);
    return a === "yes" ? "open" : a === "no" ? "refund" : null;
  }

  private takeLane(seal: string): number | null {
    for (let lane = 0; lane < LANES; lane++) {
      const l = this.lanes.get(lane);
      if (l && this.ms() < l.until) continue;
      this.lanes.set(lane, { seal, until: this.ms() + IN_FLIGHT_MS });
      return lane;
    }
    return null;
  }
}
