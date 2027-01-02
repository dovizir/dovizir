/**
 * Who still has to say whether the toman arrived, by when, and what happens if
 * they stay silent: the reminders, the lists and the "usually answers within"
 * behind them. The escrow is the truth (TomanEscrow.dueAt / settle); this only
 * watches it and tells people.
 *
 *   GET /toman/answers            the parts that wait for MY answer, the ones my
 *                                 representatives leave open, and my own record
 *   GET /toman/waiting/:account   how many wait for an account, and the first time
 *
 * Silence is receipt: three days after a part was marked sent with a receipt
 * AND a tracking code, the escrow counts it as received if the receiver said
 * nothing. So the receiver is told at once, then about 2 days, 1 day, 6 hours
 * and 1 hour before that, and again whenever a pause moved the time. Every
 * reminder carries the exact time. Without both, or for cash, silence opens a
 * dispute instead, and the reminder says that.
 *
 * COUNTED, NOT PAID. A part silence counted as received stays in the escrow
 * until no other part of its deal is open. "Not received" still stops it, so
 * it stays in the list, and people are told "released" only once it is paid.
 *
 * THE SARRAF. When a customer buys, the hawala is the sarraf's and a
 * representative answers. The sarraf may say "not received" too, so it gets
 * the reminders from 2 days before the release on (not the first one: that
 * would be a message for every purchase at every representative).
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
import { tomanEscrowAbi, SILENCE_WINDOW_S } from "@dovizir/sdk";
import type { DB } from "./db.js";
import type { Notifier, PushType } from "./push.js";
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
  /** −1 for "paid": every part of the deal that was confirmed. */
  partId: number;
  kind: "sent" | "confirmed" | "silence" | "disputed" | "closed" | "paid";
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
  parseAbiItem("event DealPaid(uint256 indexed id)"),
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
        const kind =
          l.eventName === "PartStatus" ? ([null, "sent", "confirmed"] as const)[Number(a.state)] : ({ Disputed: "disputed", ReceivedBySilence: "silence", PartClosed: "closed", DealPaid: "paid" } as const)[l.eventName];
        if (!kind) continue;
        if (!times.has(l.blockNumber)) times.set(l.blockNumber, Number((await client.getBlock({ blockNumber: l.blockNumber })).timestamp));
        events.push({ dealId: a.id as bigint, partId: Number(a.partId ?? -1), kind, by: lc(String(a.by ?? ZERO)), reason: Number(a.reason ?? 0), at: times.get(l.blockNumber)! });
      }
      return { events, next: to + 1n };
    },
  };
}

// ===================================================================== records

/** How a part's question ended. `other`: not by the receiver (the payer disputed or gave the hawala back). */
export type AnswerKind = "received" | "not-received" | "silence" | "other";

export interface AnswerRow {
  /** How the question ended; null while it waits. */
  answer: AnswerKind | null;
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
    CREATE INDEX IF NOT EXISTS toman_answers_owner ON toman_answers (owner);
    CREATE TABLE IF NOT EXISTS toman_answer_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), block TEXT NOT NULL);
  `);
}

type Raw = Record<string, unknown>;
const toRow = (x: Raw): AnswerRow => ({
  answer: x.answer as AnswerKind | null,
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

/** Silence counted it as received and it is not paid out yet: "not received" still stops it. */
const counted = (r: AnswerRow) => r.answer === "silence" && r.state === "confirmed";
/** The same in SQL, and a part that simply waits for an answer. */
const COUNTED = "(answer = 'silence' AND state = 'confirmed')";
const OPEN = `((answer IS NULL AND state = 'sent') OR ${COUNTED})`;
/** Most parts one list shows. */
const LIST = 50;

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
  /** The time has passed and silence counted it as received, but the hawala is still in the escrow. */
  counted?: true;
}

/** The first deadline of several parts one answer covers (a counted part has none left). */
export const soonest = (xs: (OpenAnswer | null)[]): OpenAnswer | null =>
  xs.reduce((a, b) => (a && b ? (a.counted !== b.counted ? (a.counted ? b : a) : b.releaseAt < a.releaseAt ? b : a) : (a ?? b)), null);

export interface TomanAnswers {
  /** Read new events and the open parts, send the reminders that are due. */
  sync(): Promise<void>;
  /** What a part still open to an answer waits for, as last read; null when nothing does. */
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
  handleOf: (account: string) => string | null;
}

export function registerTomanAnswers(app: FastifyInstance, deps: AnswerDeps): TomanAnswers {
  const { db, now } = deps;
  initAnswerSchema(db);
  const one = (d: bigint, p: number) => {
    const x = db.prepare("SELECT * FROM toman_answers WHERE deal = ? AND part = ?").get(d.toString(), p) as Raw | undefined;
    return x && toRow(x);
  };
  const rows = (where: string, ...args: unknown[]) => (db.prepare(`SELECT * FROM toman_answers WHERE ${where} ORDER BY due, CAST(deal AS INTEGER), part`).all(...args) as Raw[]).map(toRow);
  /**
   * Whose parts are followed: deals the server recorded, and deals it did not
   * (their app stopped between paying and telling us) when the hawala came from
   * the receiver or from the receiver's own sarraf. Any other unrecorded deal is
   * somebody naming a stranger as receiver, and must not make us remind them.
   */
  const ours = (r: Pick<AnswerRow, "dealId" | "confirmer" | "owner">) => deps.known(r.dealId) || r.confirmer === r.owner || deps.sarrafOfRep(r.confirmer) === r.owner;
  const id = (r: AnswerRow) => `${r.dealId}-${r.partId}`;
  /** Tell each receiver and the sarraf whose hawala it is (one person in a sale), once for a deal. */
  const tell = (list: AnswerRow[], type: PushType) => {
    const told = new Set<string>();
    for (const r of list.filter(ours))
      for (const who of [r.confirmer, r.owner]) {
        const key = `${who} ${r.dealId}`;
        if (!told.has(key)) deps.notify?.(who, type, id(r));
        told.add(key);
      }
  };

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
  const setState = (r: AnswerRow, state: PartState) => db.prepare("UPDATE toman_answers SET state = ? WHERE deal = ? AND part = ?").run(state, r.dealId.toString(), r.partId);

  async function scan(head: number, paused: boolean): Promise<void> {
    const c = db.prepare("SELECT block FROM toman_answer_cursor WHERE id = 1").get() as { block: string } | undefined;
    let from = c ? BigInt(c.block) : deps.scanFrom;
    for (let i = 0; i < 20; i++) {
      const { events, next } = await deps.chain!.eventsFrom(from);
      const silent: AnswerRow[] = [];
      for (const e of events) {
        const fresh = (r: AnswerRow) => now() - (e.at + r.skew) < 86_400;
        if (e.kind === "sent") {
          await readPart(e.dealId, e.partId, head, paused);
          db.prepare("UPDATE toman_answers SET sent_at = ? WHERE deal = ? AND part = ?").run(e.at, e.dealId.toString(), e.partId);
          continue;
        }
        if (e.kind === "paid") {
          const paid = rows(`deal = ? AND ${COUNTED}`, e.dealId.toString());
          for (const r of paid) setState(r, "closed");
          tell(paid.filter(fresh), "toman-released");
          continue;
        }
        const r = one(e.dealId, e.partId);
        if (!r) continue; // never marked sent: nobody was asked
        if (e.kind === "silence") {
          if (!answer(e.dealId, e.partId, "silence", e.at)) continue;
          setState(r, "confirmed");
          if (fresh(r)) silent.push(r);
        } else if (e.kind === "confirmed") answer(e.dealId, e.partId, "received", e.at);
        else if (e.kind === "disputed") {
          answer(e.dealId, e.partId, e.reason === 0 ? "silence" : e.by === r.confirmer ? "not-received" : "other", e.at);
          setState(r, "disputed");
        } else {
          answer(e.dealId, e.partId, "other", e.at);
          setState(r, "closed");
        }
      }
      // A deal of one part is paid in the same step: only what the deal's other parts hold back is "counted".
      tell(silent.filter((r) => counted(one(r.dealId, r.partId)!)), "toman-counted");
      db.prepare("INSERT INTO toman_answer_cursor (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block").run(next.toString());
      if (next === from) break;
      from = next;
    }
  }

  function remind(r: AnswerRow, head: number): void {
    const left = r.due - head;
    // After the release time there is nothing left to warn about; during a pause the time is not fixed yet.
    if (!deps.notify || r.state !== "sent" || left <= 0 || (r.paused && r.stage >= 0)) return;
    const stage = stageAt(left);
    const moved = r.stage >= 0 && Math.abs(r.due - r.toldDue) > MOVED_S;
    if (stage <= r.stage && !moved) return;
    db.prepare("UPDATE toman_answers SET stage = ?, told_due = ? WHERE deal = ? AND part = ?").run(stage, r.due, r.dealId.toString(), r.partId);
    const at = { at: r.due + r.skew };
    deps.notify(r.confirmer, r.releases ? "toman-answer" : "toman-answer-dispute", id(r), at);
    if (r.releases && stage > 0 && r.owner !== r.confirmer) deps.notify(r.owner, "toman-answer-owner", id(r), at);
  }

  let running: Promise<void> | null = null;
  async function pass(): Promise<void> {
    if (!deps.chain) return;
    const head = (await deps.chain.head()).timestamp;
    const until = await deps.chain.pausedUntil();
    const paused = until > head;
    await scan(head, paused);
    const all = until !== pausedSeen; // a pause started or ended early: every open time moved
    const waiting = rows("answer IS NULL").map((r) => ({ r, mine: ours(r) }));
    // Ours first. Other people's are read again only when a pause moved their time.
    for (const { r, mine } of waiting.sort((a, b) => Number(b.mine) - Number(a.mine))) {
      try {
        if (all || r.paused !== paused || (mine && r.readAt <= now() - REREAD_S)) await readPart(r.dealId, r.partId, head, paused);
        const x = mine && one(r.dealId, r.partId);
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

  const openOf = (r: AnswerRow): OpenAnswer => ({ releaseAt: r.due + r.skew, onSilence: r.releases ? "release" : "dispute", paused: r.paused, ...(counted(r) ? { counted: true } : {}) });

  /** The last parts `who` had to answer, newest first: how long each took (silence: the whole window). */
  function record(who: string): number[] {
    const rows = db
      .prepare("SELECT deal, owner, confirmer, answer, sent_at, answered_at FROM toman_answers WHERE confirmer = ? AND answer IN ('received','not-received','silence') ORDER BY answered_at DESC, deal DESC, part DESC LIMIT 200")
      .all(lc(who)) as { deal: string; owner: string; confirmer: string; answer: AnswerKind; sent_at: number; answered_at: number }[];
    return rows
      .filter((r) => deps.known(BigInt(r.deal)))
      .map((r) => (r.answer === "silence" ? SILENCE_WINDOW_S : Math.max(0, r.answered_at - r.sent_at)));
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
    const waiting = rows(`confirmer = ? AND ${OPEN}`, w).filter(ours).slice(0, LIST);
    // My hawala, a representative's answer: the parts I was reminded of.
    const owned = rows(`owner = ? AND confirmer <> owner AND releases = 1 AND ${OPEN}`, w)
      .filter((r) => (counted(r) || stageAt(r.due + r.skew - now()) > 0) && ours(r))
      .slice(0, LIST);
    const view = (r: AnswerRow) => ({
      dealId: r.dealId.toString(),
      partId: r.partId,
      usdt: r.amount.toString(),
      sentAt: r.sentAt + r.skew,
      ...openOf(r),
      ...(deps.describe(r) ?? { flow: null }),
    });
    const times = record(w);
    const broken = times.findIndex((s) => s > STREAK_S);
    return {
      waiting: waiting.map(view),
      owned: owned.map((r) => ({ ...view(r), representative: deps.handleOf(r.confirmer) })),
      mine: { usually: typical(times), streak: broken === -1 ? times.length : broken },
    };
  });

  /**
   * No sign-in: the app has none after a fresh start, and must not keep quiet
   * about a release then. It tells nobody anything new about an account: both
   * figures follow from the escrow's public events (the account is the part's
   * confirmer), and nothing only this server knows goes in. Not which deal it
   * is, who pays, or how much; and not whether the deal is recorded here, so
   * {ours} is not asked.
   */
  app.get("/toman/waiting/:account", async (req, reply) => {
    const account = String((req.params as { account: string }).account);
    if (!/^0x[0-9a-fA-F]{40}$/.test(account)) return reply.code(400).send({ error: "expected a 20-byte hex address" });
    const x = db
      .prepare(`SELECT COUNT(*) AS n, MIN(CASE WHEN state = 'sent' AND releases = 1 AND paused = 0 THEN due + skew END) AS at FROM toman_answers WHERE confirmer = ? AND ${OPEN}`)
      .get(lc(account)) as { n: number; at: number | null };
    return { count: x.n, releaseAt: x.at };
  });

  return {
    sync,
    open: (d, p) => {
      const r = one(d, p);
      return r && ((r.answer === null && r.state === "sent") || counted(r)) ? openOf(r) : null;
    },
    speed: (who) => typical(record(who)),
    waitsFor: (d, p, who) => {
      const r = one(d, p);
      return r && (r.answer === null || counted(r)) && r.confirmer === lc(who) && ours(r) ? r : null;
    },
  };
}
