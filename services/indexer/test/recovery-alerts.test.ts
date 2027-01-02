// "Recovery STARTED" alerts: sent at once, reminded at ~24h and ~60h while
// the request is pending, stopped by cancel/execute/supersede, and durable
// across restarts and push-service outages (the schedule lives in sqlite).
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createECDH, randomBytes } from "node:crypto";
import { deleteEventsFrom, openDb, upsertEvents } from "../src/db.js";
import { createPushService, initPushSchema, saveSubscription, type PushSender } from "../src/push.js";
import {
  createRecoveryAlerter,
  dueStage,
  initRecoveryAlertSchema,
  pruneReorgedRecoveryAlerts,
  recordRecoveryEvents,
  RECOVERY_ALERT_RETRY_S,
} from "../src/recovery-alerts.js";
import type { IndexedEvent } from "../src/types.js";

const T0 = 1_800_000_000;
const H = 3600;
const WHO = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const OTHER = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";

const ev = (event: string, args: Record<string, string>, blockNumber: number, blockTime = T0, logIndex = 0): IndexedEvent => ({
  contract: "recoveryModule", event, args, blockNumber, blockTime, logIndex, txHash: `0x${blockNumber.toString(16).padStart(4, "0")}`,
});
const initiated = (block = 10, at = T0, account = WHO) =>
  ev("RecoveryInitiated", { account, sarraf: OTHER, x: "0x1", y: "0x2", readyAt: String(at + 72 * H) }, block, at);

/** As the sync loop does: index the logs, then fold them into the schedule. */
const record = (db: Parameters<typeof upsertEvents>[0], batch: IndexedEvent[]) => {
  upsertEvents(db, batch);
  recordRecoveryEvents(db, batch);
};

type Sent = { endpoint: string; payload: string; opts: { TTL: number; urgency: string } };

function world(path = ":memory:", clock = { t: T0 }, sender?: PushSender) {
  const db = openDb(path);
  initPushSchema(db);
  initRecoveryAlertSchema(db);
  const sent: Sent[] = [];
  const push = createPushService({
    db,
    sender: sender ?? (async (sub, payload, opts) => (sent.push({ endpoint: sub.endpoint, payload, opts }), { statusCode: 201 })),
    now: () => clock.t,
    backoffMs: [0],
  });
  const alerter = createRecoveryAlerter({ db, push, now: () => clock.t });
  const device = (account = WHO, n = "1") =>
    saveSubscription(db, {
      account,
      endpoint: `https://fcm.googleapis.com/fcm/send/${account}-${n}`,
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    }, clock.t);
  return { db, sent, push, alerter, clock, device };
}

const at = async (w: ReturnType<typeof world>, t: number) => {
  w.clock.t = t;
  await w.alerter.tick();
};

describe("recovery alert schedule", () => {
  it("alerts at once, at ~24h and ~60h, high urgency, nothing in between or after", async () => {
    const w = world();
    w.device();
    w.device(WHO, "2");
    record(w.db, [initiated()]);
    await at(w, T0 + 5);
    expect(w.sent).toHaveLength(2); // both devices, immediately
    for (const s of w.sent) {
      expect(JSON.parse(s.payload)).toEqual({ t: "recovery" });
      expect(s.opts.urgency).toBe("high");
    }
    await at(w, T0 + 10 * H);
    await at(w, T0 + 23 * H);
    expect(w.sent).toHaveLength(2);
    await at(w, T0 + 24 * H);
    expect(w.sent).toHaveLength(4);
    await at(w, T0 + 40 * H);
    expect(w.sent).toHaveLength(4);
    await at(w, T0 + 60 * H);
    expect(w.sent).toHaveLength(6);
    await at(w, T0 + 70 * H);
    await at(w, T0 + 100 * H);
    expect(w.sent).toHaveLength(6);
  });

  it("re-scanned logs (reorg window) do not reset or duplicate the schedule", async () => {
    const w = world();
    w.device();
    record(w.db, [initiated()]);
    await at(w, T0);
    record(w.db, [initiated()]);
    record(w.db, [initiated()]);
    await at(w, T0 + 1);
    expect(w.sent).toHaveLength(1);
  });

  it.each(["RecoveryCancelled", "RecoveryExecuted"])("%s stops the reminders", async (closing) => {
    const w = world();
    w.device();
    w.device(OTHER);
    record(w.db, [initiated(10, T0), initiated(11, T0, OTHER)]);
    await at(w, T0);
    expect(w.sent).toHaveLength(2);
    record(w.db, [ev(closing, { account: WHO }, 20, T0 + H)]);
    await at(w, T0 + 24 * H);
    await at(w, T0 + 60 * H);
    // Only the other, still-pending account keeps getting reminded.
    expect(w.sent.slice(2).map((s) => s.endpoint.includes(OTHER))).toEqual([true, true]);
  });

  it("a cancel in the same batch as the initiation (resync) sends nothing", async () => {
    const w = world();
    w.device();
    record(w.db, [ev("RecoveryCancelled", { account: WHO }, 12, T0 + 60), initiated(10)]);
    await at(w, T0 + 120);
    expect(w.sent).toHaveLength(0);
  });

  it("a newer initiation supersedes the old schedule (one alert per request)", async () => {
    const w = world();
    w.device();
    record(w.db, [initiated(10, T0)]);
    await at(w, T0);
    record(w.db, [ev("RecoveryCancelled", { account: WHO }, 11, T0 + H), initiated(12, T0 + 2 * H)]);
    await at(w, T0 + 2 * H);
    await at(w, T0 + 24 * H); // old +24h: closed, new one not due yet
    expect(w.sent).toHaveLength(2);
    await at(w, T0 + 26 * H);
    expect(w.sent).toHaveLength(3);
  });

  it.each([
    ["RecoveryCancelled", "RecoveryInitiated"],
    ["DovizirRecoveryCancelled", "DovizirRecoveryInitiated"],
    ["RecoveryExecuted", "RecoveryInitiated"],
  ])("%s, then %s in the same block: the re-scan keeps the live request open", async (closing, opening) => {
    const w = world();
    w.device();
    const open = (block: number, logIndex: number) => ({ ...initiated(block), event: opening, logIndex });
    // Log 9 closes the older request, log 10 opens the live one.
    const batch = [open(9, 0), ev(closing, { account: WHO }, 10, T0, 9), open(10, 10)];
    record(w.db, batch);
    record(w.db, batch); // the next poll reads the reorg window again
    expect(w.db.prepare("SELECT block FROM recovery_alerts WHERE closed = 0").all()).toEqual([{ block: 10 }]);
    await at(w, T0);
    record(w.db, batch);
    await at(w, T0 + 24 * H);
    expect(w.sent).toHaveLength(2);
  });

  it("a second initiation in the same block supersedes the first", async () => {
    const w = world();
    w.device();
    const batch = [{ ...initiated(), logIndex: 9 }, { ...initiated(), logIndex: 10 }];
    record(w.db, batch);
    record(w.db, batch);
    await at(w, T0);
    expect(w.sent).toHaveLength(1);
  });

  it("a request that a reorg moved to an earlier block is still closed by a later cancel", () => {
    const w = world();
    const moved = (block: number) => ({ ...initiated(block), txHash: "0xaaaa", logIndex: 6 });
    record(w.db, [moved(10)]);
    record(w.db, [moved(9), ev("RecoveryCancelled", { account: WHO }, 10, T0, 2)]);
    expect(w.db.prepare("SELECT block, closed FROM recovery_alerts").all()).toEqual([{ block: 9, closed: 1 }]);
  });

  it("catching up late sends one alert for the latest due stage, not a burst", async () => {
    const w = world();
    w.device();
    record(w.db, [initiated()]);
    await at(w, T0 + 30 * H); // indexer was down for a day
    expect(w.sent).toHaveLength(1);
    await at(w, T0 + 60 * H);
    expect(w.sent).toHaveLength(2);
  });

  it("a long-stale never-closed request (resync from genesis) stays silent", async () => {
    const w = world();
    w.device();
    record(w.db, [initiated()]);
    await at(w, T0 + 72 * H + 25 * H);
    expect(w.sent).toHaveLength(0);
    expect(dueStage({ initiated_at: T0, ready_at: T0 + 72 * H, stage_sent: -1 }, T0 + 97 * H)).toBe(-1);
  });

  it("an account with no device yet still gets the later reminders once it subscribes", async () => {
    const w = world();
    record(w.db, [initiated()]);
    await at(w, T0);
    expect(w.sent).toHaveLength(0);
    w.device();
    await at(w, T0 + 24 * H);
    expect(w.sent).toHaveLength(1);
  });
});

describe("recovery alerts are durable", () => {
  it("survive an indexer restart: the schedule resumes from sqlite", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "recovery-")), "indexer.db");
    const clock = { t: T0 };
    const a = world(path, clock);
    a.device();
    record(a.db, [initiated()]);
    await at(a, T0);
    await at(a, T0 + 24 * H);
    expect(a.sent).toHaveLength(2);
    a.db.close();

    const b = world(path, clock); // restart: fresh process state, same file
    await at(b, T0 + 30 * H);
    expect(b.sent).toHaveLength(0); // the 24h reminder is not repeated
    await at(b, T0 + 60 * H);
    expect(b.sent).toHaveLength(1);
    b.db.close();
  });

  it("a push service outage keeps the stage pending; it is retried later and after a restart", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "recovery-")), "indexer.db");
    const clock = { t: T0 };
    let calls = 0;
    const down: PushSender = async () => {
      calls++;
      throw new Error("ETIMEDOUT"); // FCM filtered: no status code
    };
    const a = world(path, clock, down);
    a.device();
    record(a.db, [initiated()]);
    await at(a, T0);
    expect(calls).toBe(2); // first try + one retry in the queue
    await at(a, T0 + 60); // within the retry window: not hammered
    expect(calls).toBe(2);
    a.db.close();

    const b = world(path, clock); // restart, push service reachable again
    await at(b, T0 + RECOVERY_ALERT_RETRY_S + 1);
    expect(b.sent).toHaveLength(1);
    await at(b, T0 + RECOVERY_ALERT_RETRY_S + 2);
    expect(b.sent).toHaveLength(1);
    b.db.close();
  });

  it("a dead subscription (410) counts as handled, not as a retry", async () => {
    const w = world(":memory:", { t: T0 }, async () => {
      throw Object.assign(new Error("gone"), { statusCode: 410 });
    });
    w.device();
    record(w.db, [initiated()]);
    await at(w, T0);
    const row = w.db.prepare(`SELECT stage_sent, next_try FROM recovery_alerts`).get() as { stage_sent: number; next_try: number };
    expect(row).toEqual({ stage_sent: 0, next_try: 0 });
  });
});

// ---- verify/v1-rc1-offchain review follow-up: reorgs ----
describe("recovery alerts: reorged-out initiations", () => {
  it("an initiation that a reorg removed is dropped and never alerts", async () => {
    const w = world();
    w.device();
    record(w.db, [initiated(50)]);
    // Reorg: the sync loop deletes the window and the re-scan no longer finds the log.
    deleteEventsFrom(w.db, 45n);
    await at(w, T0); // mid-sync tick: the log is gone, nothing is sent
    await w.push.idle();
    expect(w.sent).toHaveLength(0);
    expect(pruneReorgedRecoveryAlerts(w.db, 45)).toBe(1);
    await at(w, T0 + 25 * H);
    await w.push.idle();
    expect(w.sent).toHaveLength(0);
  });

  it("a real initiation survives the prune and still alerts", async () => {
    const w = world();
    w.device();
    record(w.db, [initiated(50)]);
    expect(pruneReorgedRecoveryAlerts(w.db, 45)).toBe(0);
    await at(w, T0);
    await w.push.idle();
    expect(w.sent).toHaveLength(1);
  });
});

describe("Dovizir recovery alerts", () => {
  const dovizir = () =>
    ev("DovizirRecoveryInitiated", { account: WHO, recoverer: OTHER, x: "0x1", y: "0x2", readyAt: String(T0 + 168 * H) }, 11, T0, 1);

  it("a sarraf cancel closes only the sarraf's schedule; an execute closes both", async () => {
    const w = world();
    w.device();
    record(w.db, [initiated(), dovizir()]);
    record(w.db, [ev("RecoveryCancelled", { account: WHO }, 12)]);
    await w.alerter.tick();
    await w.push.idle();
    expect(w.sent).toHaveLength(1);
    w.clock.t = T0 + 156 * H; // the last reminder of a 7-day request
    await w.alerter.tick();
    await w.push.idle();
    expect(w.sent).toHaveLength(2);
    record(w.db, [ev("RecoveryExecuted", { account: WHO, x: "0x1", y: "0x2" }, 13)]);
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM recovery_alerts WHERE closed = 0").get()).toEqual({ n: 0 });
  });
});
