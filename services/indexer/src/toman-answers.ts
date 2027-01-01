/**
 * Who still has to say whether the toman arrived, by when, and what happens if
 * they stay silent: the reminders, the lists and the "usually answers within"
 * behind them. The escrow is the truth (TomanEscrow.dueAt / settle); this only
 * watches it and tells people.
 *
 *   GET /toman/answers   the parts that wait for MY answer, and my own record
 *
 * Silence is receipt: three days after a part was marked sent with a receipt
 * AND a tracking code, the escrow releases the hawala if the receiver said
 * nothing. So the receiver is told at once, then about 2 days, 1 day, 6 hours
 * and 1 hour before the release, and again whenever a pause moved the time.
 * Every reminder carries the exact time. Without both, or for cash, silence
 * opens a dispute instead, and the reminder says that.
 *
 * Nothing here can tell a real receipt from a false one, and a push may never
 * arrive (push.ts): the app repeats the same list and time on its first screen.
 *
 * ANSWER SPEED. "Usually answers within 15 minutes" is the middle value of the
 * last {SPEED_PARTS} parts somebody had to answer, in coarse steps; "received"
 * and "not received" count exactly the same, silence counts as the whole three
 * days. It is worth nothing in money. A person sees their own; the payer of an
 * open part sees the coarse step of the representative or sarraf they wait for.
 * A customer's is never shown to anyone else, and a streak only to its owner.
 */
import type { FastifyInstance } from "fastify";
import { parseAbiItem, type PublicClient } from "viem";
import { tomanEscrowAbi, TOMAN_CONFIRM_WINDOW_S } from "@dovizir/sdk";
import type { DB } from "./db.js";
import type { Notifier } from "./push.js";
import type { PartState } from "./toman-escrow-chain.js";

const lc = (a: string) => a.toLowerCase();
const STATES: PartState[] = ["waiting", "sent", "confirmed", "disputed", "undecided", "closed"];
const ZERO = "0x0000000000000000000000000000000000000000";

/** Reminders after the first: at most this many seconds before the release. */
export const REMIND_BEFORE_S = [48 * 3600, 24 * 3600, 6 * 3600, 3600] as const;
/** The release moved by more than this (a pause started or ended): tell them the new time. */
const MOVED_S = 60;
/** An open part is read again at least this often (a pause makes it at once). */
const REREAD_S = 60;
export const SPEED_PARTS = 20;
export const SPEED_MIN_PARTS = 5;
/** An answer within a day continues a streak. */
export const STREAK_S = 86_400;

// ===================================================================== the chain

export interface AnswerEvent {
  dealId: bigint;
  partId: number;
  kind: "sent" | "confirmed" | "silence" | "disputed" | "closed";
  by: string;
  /** Disputed only: 0 = the escrow's own. */
  reason: number;
  at: number;
}

export interface AnswerPart {
  state: PartState;
  amount: bigint;
  payer: string;
  confirmer: string;
  /** Who put the hawala in. */
  owner: string;
  since: number;
  /** When silence acts (the escrow's clock, paused time added). */
  due: number;
  /** What silence does then: release the hawala, or open a dispute. */
  releases: boolean;
}

export interface AnswerChain {
  head(): Promise<{ number: bigint; timestamp: number }>;
  /** When the protocol's pause ends (0 or past: not paused). */
  pausedUntil(): Promise<number>;
  part(dealId: bigint, partId: number): Promise<AnswerPart>;
  /** Part events in fromBlock..min(head, fromBlock + page − 1) in chain order, and the next block to scan. */
  eventsFrom(fromBlock: bigint): Promise<{ events: AnswerEvent[]; next: bigint }>;
}

const EVENTS = [
  parseAbiItem("event PartStatus(uint256 indexed id, uint256 partId, uint8 state, address indexed by, bytes32 ref)"),
  parseAbiItem("event Disputed(uint256 indexed id, uint256 partId, address indexed by, uint8 reason, uint64 drawBlock)"),
  parseAbiItem("event ReceivedBySilence(uint256 indexed id, uint256 partId)"),
  parseAbiItem("event PartClosed(uint256 indexed id, uint256 partId, uint256 toPayee, uint256 toOwner)"),
] as const;
const GUARD_VIEWS = [parseAbiItem("function guard() view returns (address)"), parseAbiItem("function pausedUntil() view returns (uint64)")] as const;

export function viemAnswerChain(client: PublicClient, address: `0x${string}`, iouToken: `0x${string}`): AnswerChain {
  const read = <T>(functionName: string, args: readonly unknown[]) =>
    client.readContract({ address, abi: tomanEscrowAbi, functionName, args } as never) as Promise<T>;
  let guard: `0x${string}` | null = null;
  return {
    async head() {
      const b = await client.getBlock({ blockTag: "latest" });
      return { number: b.number, timestamp: Number(b.timestamp) };
    },
    async pausedUntil() {
      guard ??= await client.readContract({ address: iouToken, abi: GUARD_VIEWS, functionName: "guard" });
      if (guard === ZERO) return 0;
      return Number(await client.readContract({ address: guard, abi: GUARD_VIEWS, functionName: "pausedUntil" }));
    },
    async part(dealId, partId) {
      const [p, due, d] = await Promise.all([
        read<Record<string, unknown>>("partOf", [dealId, BigInt(partId)]),
        read<bigint>("dueAt", [dealId, BigInt(partId)]),
        read<{ owner: string }>("dealOf", [dealId]),
      ]);
      return {
        state: STATES[Number(p.state)] ?? "closed",
        amount: p.amount as bigint,
        payer: lc(p.payer as string),
        confirmer: lc(p.confirmer as string),
        owner: lc(d.owner),
        since: Number(p.since),
        due: Number(due),
        releases: p.silenceReleases as boolean,
      };
    },
    async eventsFrom(fromBlock) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (fromBlock > head) return { events: [], next: fromBlock };
      const to = fromBlock + 4_999n < head ? fromBlock + 4_999n : head;
      const logs = await client.getLogs({ address, events: EVENTS, fromBlock, toBlock: to });
      const times = new Map<bigint, number>();
      const events: AnswerEvent[] = [];
      for (const l of logs) {
        const a = l.args as Record<string, unknown>;
        const st = Number(a.state);
        const kind =
          l.eventName === "PartStatus" ? (st === 1 ? "sent" : st === 2 ? "confirmed" : null) : l.eventName === "Disputed" ? "disputed" : l.eventName === "ReceivedBySilence" ? "silence" : "closed";
        if (!kind) continue;
        if (!times.has(l.blockNumber)) times.set(l.blockNumber, Number((await client.getBlock({ blockNumber: l.blockNumber })).timestamp));
        events.push({ dealId: a.id as bigint, partId: Number(a.partId), kind, by: lc(String(a.by ?? ZERO)), reason: Number(a.reason ?? 0), at: times.get(l.blockNumber)! });
      }
      return { events, next: to + 1n };
    },
  };
}

// ===================================================================== records

/** How a part's question ended. `other`: not by the receiver (the payer disputed or gave the hawala back). */
export type AnswerKind = "received" | "not-received" | "silence" | "other";

export interface AnswerRow {
  dealId: bigint;
  partId: number;
  payer: string;
  confirmer: string;
  owner: string;
  amount: bigint;
  state: PartState;
  /** The escrow's clock. */
  sentAt: number;
  due: number;
  releases: boolean;
  /** Seconds to add to the escrow's clock to get the server's (0 on a real chain; a test chain may run ahead). */
  skew: number;
  paused: boolean;
  /** The last reminder sent: -1 none, 0 the first, then the index + 1 in {REMIND_BEFORE_S}. */
  stage: number;
  /** The time that reminder gave. */
  toldDue: number;
  readAt: number;
}

export function initAnswerSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS toman_answers (
      deal        TEXT NOT NULL,
      part        INTEGER NOT NULL,
      payer       TEXT NOT NULL,
      confirmer   TEXT NOT NULL,
      owner       TEXT NOT NULL,
      amount      TEXT NOT NULL,
      state       TEXT NOT NULL,
      sent_at     INTEGER NOT NULL,
      due         INTEGER NOT NULL,
      releases    INTEGER NOT NULL,
      skew        INTEGER NOT NULL DEFAULT 0,
      paused      INTEGER NOT NULL DEFAULT 0,
      stage       INTEGER NOT NULL DEFAULT -1,
      told_due    INTEGER NOT NULL DEFAULT 0,
      read_at     INTEGER NOT NULL DEFAULT 0,
      answer      TEXT,               -- NULL while it waits; received | not-received | silence | other
      answered_at INTEGER,
      PRIMARY KEY (deal, part)
    );
    CREATE INDEX IF NOT EXISTS toman_answers_confirmer ON toman_answers (confirmer, answered_at);
    CREATE TABLE IF NOT EXISTS toman_answer_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), block TEXT NOT NULL);
  `);
}

type Raw = Record<string, unknown>;
const toRow = (x: Raw): AnswerRow => ({
  dealId: BigInt(x.deal as string),
  partId: x.part as number,
  payer: x.payer as string,
  confirmer: x.confirmer as string,
  owner: x.owner as string,
  amount: BigInt(x.amount as string),
  state: x.state as PartState,
  sentAt: x.sent_at as number,
  due: x.due as number,
  releases: x.releases === 1,
  skew: x.skew as number,
  paused: x.paused === 1,
  stage: x.stage as number,
  toldDue: x.told_due as number,
  readAt: x.read_at as number,
});

/** The reminder a part is at when `left` seconds remain (0 = the first one). */
export const stageAt = (left: number): number => REMIND_BEFORE_S.filter((s) => left <= s).length;

export type Speed = "5m" | "15m" | "1h" | "1d" | "3d";
/** The coarse step a typical answer time falls in. */
export const speedStep = (s: number): Speed => (s <= 300 ? "5m" : s <= 900 ? "15m" : s <= 3600 ? "1h" : s <= 86_400 ? "1d" : "3d");

export interface OpenAnswer {
  /** When silence acts, in the server's clock. */
  releaseAt: number;
  onSilence: "release" | "dispute";
  /** The protocol is paused: the time may still move. */
  paused: boolean;
}

/** The first deadline of several parts one answer covers. */
export const soonest = (xs: (OpenAnswer | null)[]): OpenAnswer | null => xs.reduce((a, b) => (a && b ? (b.releaseAt < a.releaseAt ? b : a) : (a ?? b)), null);

export interface TomanAnswers {
  /** Read new events and the open parts, send the reminders that are due. */
  sync(): Promise<void>;
  /** An open part's deadline, as last read; null when nothing waits. */
  open(dealId: bigint, partId: number): OpenAnswer | null;
  /** The coarse step for the one who waits for `who` (representatives and sarrafs only: the caller checks). */
  speed(who: string): Speed | null;
  /** A part that waits for `who`'s answer (any deal the reminders cover, recorded here or not). */
  waitsFor(dealId: bigint, partId: number, who: string): AnswerRow | null;
}

export interface AnswerDeps {
  db: DB;
  chain: AnswerChain | null;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  notify?: Notifier;
  now: () => number;
  /** First block to scan (the deployment's start block). */
  scanFrom: bigint;
  /** A deal the server recorded. */
  known: (dealId: bigint) => boolean;
  /** The sarraf a representative works for. */
  sarrafOfRep: (account: string) => string | undefined;
  /** What the list says about a part (null: a deal the server did not record). */
  describe: (row: AnswerRow) => Record<string, unknown> | null;
}

export function registerTomanAnswers(app: FastifyInstance, deps: AnswerDeps): TomanAnswers {
  const { db, now } = deps;
  initAnswerSchema(db);
  const one = (d: bigint, p: number) => {
    const x = db.prepare("SELECT * FROM toman_answers WHERE deal = ? AND part = ?").get(d.toString(), p) as Raw | undefined;
    return x && { ...toRow(x), answer: x.answer as AnswerKind | null };
  };
  /**
   * Whose parts are followed: deals the server recorded, and deals it did not
   * (their app stopped between paying and telling us) when the hawala came from
   * the receiver or from the receiver's own sarraf. Any other unrecorded deal is
   * somebody naming a stranger as receiver, and must not make us remind them.
   */
  const ours = (r: Pick<AnswerRow, "dealId" | "confirmer" | "owner">) => deps.known(r.dealId) || r.confirmer === r.owner || deps.sarrafOfRep(r.confirmer) === r.owner;

  let pausedSeen = -1;

  async function readPart(dealId: bigint, partId: number, head: number, paused: boolean): Promise<void> {
    const p = await deps.chain!.part(dealId, partId);
    const diff = now() - head;
    const skew = Math.abs(diff) < 120 ? 0 : diff;
    db.prepare(
      `INSERT INTO toman_answers (deal, part, payer, confirmer, owner, amount, state, sent_at, due, releases, skew, paused, read_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(deal, part) DO UPDATE SET state = excluded.state, amount = excluded.amount, skew = excluded.skew, paused = excluded.paused, read_at = excluded.read_at,
         due = CASE WHEN excluded.state = 'sent' THEN excluded.due ELSE due END`,
    ).run(
      dealId.toString(), partId, p.payer, p.confirmer, p.owner, p.amount.toString(), p.state, p.since,
      p.state === "sent" ? p.due : 0, p.releases ? 1 : 0, skew, paused ? 1 : 0, now(),
    );
  }

  const answer = (d: bigint, p: number, kind: AnswerKind, at: number) =>
    db.prepare("UPDATE toman_answers SET answer = ?, answered_at = ? WHERE deal = ? AND part = ? AND answer IS NULL").run(kind, at, d.toString(), p).changes === 1;

  async function scan(head: number, paused: boolean): Promise<void> {
    const c = db.prepare("SELECT block FROM toman_answer_cursor WHERE id = 1").get() as { block: string } | undefined;
    let from = c ? BigInt(c.block) : deps.scanFrom;
    for (let i = 0; i < 20; i++) {
      const { events, next } = await deps.chain!.eventsFrom(from);
      for (const e of events) {
        if (e.kind === "sent") {
          await readPart(e.dealId, e.partId, head, paused);
          db.prepare("UPDATE toman_answers SET sent_at = ? WHERE deal = ? AND part = ?").run(e.at, e.dealId.toString(), e.partId);
          continue;
        }
        const r = one(e.dealId, e.partId);
        if (!r) continue; // never marked sent: nobody was asked
        if (e.kind === "silence") {
          const fresh = answer(e.dealId, e.partId, "silence", e.at);
          if (fresh && ours(r) && now() - (e.at + r.skew) < 86_400) deps.notify?.(r.confirmer, "toman-released", `${e.dealId}-${e.partId}`);
        } else if (e.kind === "confirmed") answer(e.dealId, e.partId, "received", e.at);
        else if (e.kind === "disputed") answer(e.dealId, e.partId, e.reason === 0 ? "silence" : e.by === r.confirmer ? "not-received" : "other", e.at);
        else answer(e.dealId, e.partId, "other", e.at);
      }
      db.prepare("INSERT INTO toman_answer_cursor (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block").run(next.toString());
      if (next === from) break;
      from = next;
    }
  }

  function remind(r: AnswerRow, head: number): void {
    const left = r.due - head;
    // After the release time there is nothing left to warn about; during a pause the time is not fixed yet.
    if (!deps.notify || r.state !== "sent" || left <= 0 || (r.paused && r.stage >= 0) || !ours(r)) return;
    const stage = stageAt(left);
    const moved = r.stage >= 0 && Math.abs(r.due - r.toldDue) > MOVED_S;
    if (stage <= r.stage && !moved) return;
    db.prepare("UPDATE toman_answers SET stage = ?, told_due = ? WHERE deal = ? AND part = ?").run(stage, r.due, r.dealId.toString(), r.partId);
    deps.notify(r.confirmer, r.releases ? "toman-answer" : "toman-answer-dispute", `${r.dealId}-${r.partId}`, { at: r.due + r.skew });
  }

  let running: Promise<void> | null = null;
  async function pass(): Promise<void> {
    if (!deps.chain) return;
    const head = (await deps.chain.head()).timestamp;
    const until = await deps.chain.pausedUntil();
    const paused = until > head;
    await scan(head, paused);
    const all = until !== pausedSeen; // a pause started or ended early: every open time moved
    const waiting = (db.prepare("SELECT * FROM toman_answers WHERE answer IS NULL").all() as Raw[]).map(toRow);
    for (const r of waiting) {
      try {
        if (all || r.paused !== paused || r.readAt <= now() - REREAD_S) await readPart(r.dealId, r.partId, head, paused);
        const x = one(r.dealId, r.partId);
        if (x && x.answer === null) remind(x, head);
      } catch (e) {
        console.log(`[toman] answer ${r.dealId}/${r.partId}: ${(e as Error).name}`);
        return; // the pause is not recorded as seen: all are read again next time
      }
    }
    pausedSeen = until;
  }
  const sync = () =>
    (running ??= pass()
      .catch((e) => console.log(`[toman] answers: ${(e as Error).name}`))
      .finally(() => (running = null)));

  const openOf = (r: AnswerRow): OpenAnswer => ({ releaseAt: r.due + r.skew, onSilence: r.releases ? "release" : "dispute", paused: r.paused });

  /** The last parts `who` had to answer, newest first: how long each took (silence: the whole window). */
  function record(who: string): number[] {
    const rows = db
      .prepare("SELECT deal, owner, confirmer, answer, sent_at, answered_at FROM toman_answers WHERE confirmer = ? AND answer IN ('received','not-received','silence') ORDER BY answered_at DESC, deal DESC, part DESC LIMIT 200")
      .all(lc(who)) as { deal: string; owner: string; confirmer: string; answer: AnswerKind; sent_at: number; answered_at: number }[];
    return rows
      .filter((r) => deps.known(BigInt(r.deal)))
      .map((r) => (r.answer === "silence" ? TOMAN_CONFIRM_WINDOW_S : Math.max(0, r.answered_at - r.sent_at)));
  }
  const typical = (times: number[]): Speed | null => {
    const last = times.slice(0, SPEED_PARTS);
    if (last.length < SPEED_MIN_PARTS) return null;
    return speedStep([...last].sort((a, b) => a - b)[Math.floor(last.length / 2)]!);
  };

  app.get("/toman/answers", async (req, reply) => {
    const who = deps.reader(req);
    if (!who) return reply.code(401).send({ error: "sign in first: POST /session/challenge, then /session" });
    const w = lc(who);
    const waiting = (db.prepare("SELECT * FROM toman_answers WHERE confirmer = ? AND answer IS NULL AND state = 'sent' ORDER BY due LIMIT 50").all(w) as Raw[]).map(toRow).filter(ours);
    const times = record(w);
    const broken = times.findIndex((s) => s > STREAK_S);
    return {
      waiting: waiting.map((r) => ({
        dealId: r.dealId.toString(),
        partId: r.partId,
        usdt: r.amount.toString(),
        sentAt: r.sentAt + r.skew,
        ...openOf(r),
        ...(deps.describe(r) ?? { flow: null }),
      })),
      mine: { usually: typical(times), streak: broken === -1 ? times.length : broken },
    };
  });

  return {
    sync,
    open: (d, p) => {
      const r = one(d, p);
      return r && r.answer === null && r.state === "sent" ? openOf(r) : null;
    },
    speed: (who) => typical(record(who)),
    waitsFor: (d, p, who) => {
      const r = one(d, p);
      return r && r.answer === null && r.confirmer === lc(who) && ours(r) ? r : null;
    },
  };
}
