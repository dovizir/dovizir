// Silence is receipt: who is reminded, when, with which exact time; what the
// lists say; how a pause moves it; and what the answer-speed shows to whom.
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { registerTomanAnswers, speedStep, stageAt, type AnswerChain, type AnswerEvent, type AnswerPart } from "../src/toman-answers.js";

const T0 = 1_800_000_000;
const DAY = 86_400;
const H = 3_600;
const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const [cust, rep, sarraf, stranger] = [a(1), a(2), a(3), a(4)] as const;

function setup(skew = 0) {
  const db = openDb(":memory:");
  const s = { t: T0, block: 1n, pausedUntil: 0, pausedSeconds: 0, fail: false, reads: 0 };
  const parts = new Map<string, AnswerPart & { pausedAtSent: number }>();
  const events: (AnswerEvent & { block: bigint })[] = [];
  const known = new Set<bigint>();
  const pushed: unknown[][] = [];
  const due = (p: AnswerPart & { pausedAtSent: number }) => {
    const d = p.since + 3 * DAY + s.pausedSeconds - p.pausedAtSent;
    return s.pausedUntil > s.t ? Math.max(d + s.pausedUntil - s.t, s.pausedUntil) : d;
  };
  const chain: AnswerChain = {
    head: async () => ({ number: s.block, timestamp: s.t + skew }),
    pausedUntil: async () => (s.pausedUntil ? s.pausedUntil + skew : 0),
    part: async (d, p) => {
      s.reads++;
      if (s.fail) throw new Error("rpc down");
      const x = parts.get(`${d}/${p}`)!;
      return { ...x, since: x.since + skew, due: x.state === "sent" ? due(x) + skew : 0 };
    },
    eventsFrom: async (from) => ({ events: events.filter((e) => e.block >= from).map((e) => ({ ...e, at: e.at + skew })), next: s.block + 1n }),
  };
  const app = Fastify();
  const answers = registerTomanAnswers(app, {
    db,
    chain,
    reader: (req) => (req.headers["x-who"] as string | undefined) ?? null,
    notify: (...x) => void pushed.push(x),
    now: () => s.t,
    scanFrom: 0n,
    known: (d) => known.has(d),
    sarrafOfRep: (x) => (x === rep ? sarraf : undefined),
    describe: (r) => (known.has(r.dealId) ? { flow: 1, ref: `sale-${r.dealId}` } : null),
  });
  const emit = (dealId: bigint, partId: number, kind: AnswerEvent["kind"], by = a(0), reason = 0) => {
    s.block++;
    events.push({ dealId, partId, kind, by, reason, at: s.t, block: s.block });
  };
  const send = (dealId: bigint, over: Partial<AnswerPart> = {}, partId = 0) => {
    parts.set(`${dealId}/${partId}`, { state: "sent", amount: 5_000_000n, payer: rep, confirmer: cust, owner: cust, since: s.t, due: 0, releases: true, pausedAtSent: s.pausedSeconds, ...over });
    emit(dealId, partId, "sent");
  };
  const end = (dealId: bigint, kind: AnswerEvent["kind"], by: string = cust, reason = 1, partId = 0) => {
    const p = parts.get(`${dealId}/${partId}`)!;
    p.state = kind === "disputed" ? "disputed" : "closed";
    if (kind === "silence") emit(dealId, partId, "silence");
    emit(dealId, partId, kind === "silence" ? "confirmed" : kind, by, reason);
  };
  /** A deal answered after `s` seconds. */
  const answered = async (dealId: bigint, secs: number, kind: AnswerEvent["kind"] = "confirmed", over: Partial<AnswerPart> = {}) => {
    known.add(dealId);
    send(dealId, over);
    await answers.sync();
    s.t += secs;
    end(dealId, kind, over.confirmer ?? cust);
    await answers.sync();
  };
  const list = async (who: string) => (await app.inject({ url: "/toman/answers", headers: { "x-who": who } })).json();
  return { db, s, app, answers, known, pushed, parts, send, end, answered, list, go: async (secs: number) => ((s.t += secs), await answers.sync()) };
}

describe("reminders before silence counts as receipt", () => {
  it("at once, then 48 h, 24 h, 6 h and 1 h before, each once and with the exact time", async () => {
    const x = setup();
    x.known.add(7n);
    x.send(7n);
    const at = T0 + 3 * DAY;
    await x.answers.sync();
    expect(x.pushed).toEqual([[cust, "toman-answer", "7-0", { at }]]);
    await x.go(60);
    await x.go(23 * H);
    expect(x.pushed).toHaveLength(1);
    await x.go(H); // 48 h (less a minute) left
    expect(x.pushed).toHaveLength(2);
    await x.go(DAY);
    await x.go(60);
    await x.go(18 * H);
    await x.go(5 * H);
    expect(x.pushed).toHaveLength(5);
    expect(x.pushed.every((p) => (p[3] as { at: number }).at === at)).toBe(true);
    // Released: told once; nothing follows.
    await x.go(H);
    x.end(7n, "silence");
    await x.answers.sync();
    await x.go(60);
    expect(x.pushed).toHaveLength(6);
    expect(x.pushed[5]).toEqual([cust, "toman-released", "7-0"]);
  });

  it("an indexer that was down sends one reminder, not all it missed; an answer stops them", async () => {
    const x = setup();
    x.known.add(7n);
    x.send(7n);
    await x.answers.sync();
    await x.go(3 * DAY - 2 * H);
    expect(x.pushed).toHaveLength(2);
    x.end(7n, "disputed");
    await x.go(90 * 60);
    expect(x.pushed).toHaveLength(2);
    expect((await x.list(cust)).waiting).toEqual([]);
  });

  it("without a receipt and its code the reminder says a dispute opens", async () => {
    const x = setup();
    x.known.add(7n);
    x.send(7n, { releases: false });
    await x.answers.sync();
    expect(x.pushed[0]![1]).toBe("toman-answer-dispute");
    expect((await x.list(cust)).waiting[0]).toMatchObject({ onSilence: "dispute" });
  });

  it("a pause: no countdown while it lasts, the new exact time once it ends, also after a second one", async () => {
    const x = setup();
    x.known.add(7n);
    x.send(7n);
    await x.answers.sync();
    for (let i = 1; i <= 2; i++) {
      const n = x.pushed.length;
      await x.go(H);
      x.s.pausedUntil = x.s.t + 72 * H;
      await x.answers.sync();
      expect((await x.list(cust)).waiting[0]).toMatchObject({ paused: true, releaseAt: T0 + 3 * DAY + (i - 1) * 10 * H + 72 * H });
      // Ended early after 10 hours: the time comes earlier than shown during the pause.
      await x.go(10 * H);
      expect(x.pushed).toHaveLength(n);
      x.s.pausedUntil = 0;
      x.s.pausedSeconds += 10 * H;
      await x.answers.sync();
      const at = T0 + 3 * DAY + i * 10 * H;
      expect(x.pushed.slice(n)).toEqual([[cust, "toman-answer", "7-0", { at }]]);
      expect(x.answers.open(7n, 0)).toEqual({ releaseAt: at, onSilence: "release", paused: false });
    }
  });

  it("a failed read while a pause starts is made again", async () => {
    const x = setup();
    x.known.add(7n);
    x.send(7n);
    await x.answers.sync();
    x.s.pausedUntil = x.s.t + 72 * H;
    x.s.fail = true;
    await x.answers.sync();
    expect(x.answers.open(7n, 0)!.paused).toBe(false);
    x.s.fail = false;
    await x.answers.sync();
    expect(x.answers.open(7n, 0)!.paused).toBe(true);
  });

  it("a chain whose clock runs ahead: times are given in the server's", async () => {
    const x = setup(10 * DAY);
    x.known.add(7n);
    x.send(7n);
    await x.answers.sync();
    expect(x.pushed[0]![3]).toEqual({ at: T0 + 3 * DAY });
    expect((await x.list(cust)).waiting[0]).toMatchObject({ sentAt: T0, releaseAt: T0 + 3 * DAY });
  });

  it("deals the server never recorded: reminded when the hawala is the receiver's own or their sarraf's, never because a stranger named them", async () => {
    const x = setup();
    x.send(1n); // the customer's own hawala
    x.send(2n, { confirmer: rep, payer: cust, owner: sarraf }); // the representative's sarraf's
    x.send(3n, { confirmer: cust, payer: stranger, owner: stranger });
    x.send(4n, { confirmer: rep, payer: stranger, owner: stranger });
    await x.answers.sync();
    expect(x.pushed.map((p) => p[2])).toEqual(["1-0", "2-0"]);
    expect((await x.list(cust)).waiting.map((w: { dealId: string; flow: unknown }) => [w.dealId, w.flow])).toEqual([["1", null]]);
    expect(x.answers.waitsFor(1n, 0, cust)).not.toBeNull();
    expect(x.answers.waitsFor(1n, 0, rep)).toBeNull();
    expect(x.answers.waitsFor(3n, 0, cust)).toBeNull();
  });

  it("only the receiver sees the list; no address in it", async () => {
    const x = setup();
    x.known.add(7n);
    x.send(7n);
    await x.answers.sync();
    expect((await x.app.inject({ url: "/toman/answers" })).statusCode).toBe(401);
    for (const w of [rep, sarraf, stranger]) expect((await x.list(w)).waiting).toEqual([]);
    const l = await x.list(cust);
    expect(l.waiting).toHaveLength(1);
    expect(JSON.stringify(l)).not.toMatch(/0x/);
  });
});

describe("how fast somebody answers", () => {
  it("received and not received count the same; fewer than five say nothing", async () => {
    const [x, y] = [setup(), setup()];
    for (let i = 1n; i <= 4n; i++) await x.answered(i, 200, "confirmed");
    expect((await x.list(cust)).mine).toEqual({ usually: null, streak: 4 });
    await x.answered(5n, 200, "confirmed");
    for (let i = 1n; i <= 5n; i++) await y.answered(i, 200, "disputed");
    expect((await x.list(cust)).mine).toEqual({ usually: "5m", streak: 5 });
    expect((await y.list(cust)).mine).toEqual((await x.list(cust)).mine);
  });

  it("silence counts as the whole three days and ends the streak; the payer's own dispute is not the receiver's answer", async () => {
    const x = setup();
    for (let i = 1n; i <= 3n; i++) await x.answered(i, 200);
    for (let i = 4n; i <= 7n; i++) await x.answered(i, 3 * DAY, "silence");
    expect((await x.list(cust)).mine).toEqual({ usually: "3d", streak: 0 });
    await x.answered(8n, 100);
    expect((await x.list(cust)).mine.streak).toBe(1);
    x.known.add(9n);
    x.send(9n);
    await x.answers.sync();
    x.end(9n, "disputed", rep);
    await x.answers.sync();
    expect((await x.list(cust)).mine.streak).toBe(1);
  });

  it("deals the server did not record do not build a reputation", async () => {
    const x = setup();
    for (let i = 1n; i <= 6n; i++) {
      await x.answered(i, 10);
      x.known.delete(i);
    }
    expect(x.answers.speed(cust)).toBeNull();
  });

  it("steps", () => {
    expect([0, 300, 301, 900, 3600, 3601, DAY, DAY + 1].map(speedStep)).toEqual(["5m", "5m", "15m", "15m", "1h", "1d", "1d", "3d"]);
    expect([3 * DAY, 48 * H, DAY, 6 * H, H, 1].map(stageAt)).toEqual([0, 1, 2, 3, 4, 4]);
  });
});
