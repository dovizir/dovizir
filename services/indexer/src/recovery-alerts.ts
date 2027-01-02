/**
 * "Recovery STARTED on your account" alerts: the main out-of-app defence
 * against a sarraf recovering a member who does not open the app during the
 * 72-hour RecoveryModule delay (accounts audit, PR #75). BEST EFFORT, not a
 * full fix: it rides web push, which FCM filtering in Iran can block; the
 * out-of-band alert channel is still an open decision.
 *
 * Schedule, per RecoveryInitiated log: an alert at once, then reminders at
 * +24h and +60h (Dovizir's 7-day requests: +24h, +3d, +5d, +6.5d), while the
 * request is still pending (not cancelled or executed, and no newer initiation
 * of the same kind for the account).
 *
 * Durable: the schedule lives in sqlite (recovery_alerts), written by the sync
 * loop from chain events. A stage is marked sent only AFTER a delivery
 * attempt finished (deliver() resolves per device), so a restart, a crash or
 * an unreachable push service just means the next tick sends it again. The
 * in-memory push queue only carries the request while it is in flight.
 */
import type { DB } from "./db.js";
import type { IndexedEvent } from "./types.js";
import type { PushService } from "./push.js";

/** Offsets from the initiation (seconds): now, ~24h, ~60h. */
export const RECOVERY_ALERT_STAGES_S = [0, 24 * 3600, 60 * 3600];
export const DOVIZIR_ALERT_STAGES_S = [0, 24 * 3600, 72 * 3600, 120 * 3600, 156 * 3600];
const stagesOf = (kind: string | undefined) => (kind === "dovizir" ? DOVIZIR_ALERT_STAGES_S : RECOVERY_ALERT_STAGES_S);
/** Retry a stage whose every device failed transiently (FCM unreachable) after this long. */
export const RECOVERY_ALERT_RETRY_S = 600;
/** Past readyAt + this, a never-closed request is stale (resync safety): no more alerts. */
export const RECOVERY_ALERT_GRACE_S = 24 * 3600;

export function initRecoveryAlertSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_alerts (
      id           TEXT PRIMARY KEY,     -- txHash:logIndex of RecoveryInitiated
      account      TEXT NOT NULL,
      block        INTEGER NOT NULL,
      initiated_at INTEGER NOT NULL,     -- block time
      ready_at     INTEGER NOT NULL,
      closed       INTEGER NOT NULL DEFAULT 0,
      stage_sent   INTEGER NOT NULL DEFAULT -1,
      next_try     INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS recovery_alerts_open ON recovery_alerts(closed, account);
  `);
  const cols = db.prepare(`PRAGMA table_info(recovery_alerts)`).all() as { name: string }[];
  if (!cols.some((c) => c.name === "kind"))
    db.exec(`ALTER TABLE recovery_alerts ADD COLUMN kind TEXT NOT NULL DEFAULT 'sarraf'`);
}

/**
 * Fold one sync batch into the schedule. Idempotent: the sync loop re-scans
 * its reorg window every poll, so the same logs arrive again and again.
 */
export function recordRecoveryEvents(db: DB, batch: IndexedEvent[]): void {
  if (!batch.some((e) => e.contract === "recoveryModule")) return;
  initRecoveryAlertSchema(db); // sync-cli and tests may not have created it
  // A reorg can move the same transaction to another block: keep the position current.
  const insert = db.prepare(
    `INSERT INTO recovery_alerts (id, account, block, initiated_at, ready_at, kind) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET block = excluded.block, initiated_at = excluded.initiated_at, ready_at = excluded.ready_at`,
  );
  // An execute closes every request of the account, a cancel those of its kind;
  // a new initiation supersedes older ones (one request per account and kind).
  // Each closes only rows logged BEFORE it, also within its own block: on a
  // re-scan the rows after it exist already. The log index is the end of the id.
  const before = `(block, CAST(substr(id, instr(id, ':') + 1) AS INTEGER)) < (?, ?)`;
  const closeUpTo = db.prepare(`UPDATE recovery_alerts SET closed = 1 WHERE account = ? AND ${before} AND closed = 0`);
  const closeKind = db.prepare(
    `UPDATE recovery_alerts SET closed = 1 WHERE account = ? AND ${before} AND kind = ? AND closed = 0`,
  );
  const sorted = batch
    .filter((e) => e.contract === "recoveryModule" && e.args.account)
    .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  db.transaction(() => {
    for (const e of sorted) {
      const account = e.args.account.toLowerCase();
      if (e.event === "RecoveryInitiated" || e.event === "DovizirRecoveryInitiated") {
        const kind = e.event === "RecoveryInitiated" ? "sarraf" : "dovizir";
        insert.run(`${e.txHash}:${e.logIndex}`, account, e.blockNumber, e.blockTime, Number(e.args.readyAt ?? 0), kind);
        closeKind.run(account, e.blockNumber, e.logIndex, kind);
      } else if (e.event === "RecoveryCancelled") closeKind.run(account, e.blockNumber, e.logIndex, "sarraf");
      else if (e.event === "DovizirRecoveryCancelled") closeKind.run(account, e.blockNumber, e.logIndex, "dovizir");
      else if (e.event === "RecoveryExecuted") closeUpTo.run(account, e.blockNumber, e.logIndex);
    }
  })();
}

/**
 * Reorg cleanup, run by syncOnce AFTER it re-scanned [fromBlock, head]: a
 * schedule entry in that range whose RecoveryInitiated log is no longer in the
 * events table was reorged out, and must not keep alerting. Returns the count.
 */
export function pruneReorgedRecoveryAlerts(db: DB, fromBlock: number): number {
  initRecoveryAlertSchema(db);
  return db
    .prepare(
      `DELETE FROM recovery_alerts WHERE block >= ? AND NOT EXISTS (
         SELECT 1 FROM events e WHERE e.contract = 'recoveryModule'
           AND e.event IN ('RecoveryInitiated', 'DovizirRecoveryInitiated')
           AND (e.tx_hash || ':' || e.log_index) = recovery_alerts.id)`,
    )
    .run(fromBlock).changes;
}

/** Is the entry's RecoveryInitiated log (still) in the indexed chain? */
function stillOnChain(db: DB, id: string): boolean {
  const i = id.lastIndexOf(":");
  return !!db
    .prepare(
      `SELECT 1 FROM events WHERE tx_hash = ? AND log_index = ? AND contract = 'recoveryModule'
         AND event IN ('RecoveryInitiated', 'DovizirRecoveryInitiated')`,
    )
    .get(id.slice(0, i), Number(id.slice(i + 1)));
}

interface Row {
  id: string;
  account: string;
  initiated_at: number;
  ready_at: number;
  stage_sent: number;
  kind?: string;
}

/** The highest stage due at `now` that was not sent yet, or -1. Catch-up sends one alert, not three. */
export function dueStage(r: Pick<Row, "initiated_at" | "ready_at" | "stage_sent" | "kind">, now: number): number {
  if (r.ready_at && now > r.ready_at + RECOVERY_ALERT_GRACE_S) return -1;
  let k = -1;
  stagesOf(r.kind).forEach((off, i) => {
    if (now >= r.initiated_at + off) k = i;
  });
  return k > r.stage_sent ? k : -1;
}

/** One pass over the open schedule. Safe to call often and concurrently with itself. */
export function createRecoveryAlerter(o: {
  db: DB;
  push: Pick<PushService, "deliver">;
  now?: () => number;
  log?: (m: string) => void;
}): { tick(): Promise<void> } {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const inflight = new Set<string>();
  return {
    async tick() {
      let rows: Row[];
      try {
        rows = o.db
          .prepare(
            `SELECT id, account, initiated_at, ready_at, stage_sent, kind FROM recovery_alerts
             WHERE closed = 0 AND next_try <= ? AND stage_sent < ?`,
          )
          .all(now(), DOVIZIR_ALERT_STAGES_S.length - 1) as Row[];
      } catch {
        return;
      }
      await Promise.all(
        rows.map(async (r) => {
          const stage = dueStage(r, now());
          if (stage < 0 || inflight.has(r.id)) return;
          // Re-verify before each send: mid-sync (reorg window deleted, not yet
          // re-scanned) or after a reorg the log may be gone. Skipping is safe:
          // the stage stays unsent, so a real request alerts on the next tick.
          if (!stillOnChain(o.db, r.id)) return;
          inflight.add(r.id);
          try {
            const res = await o.push.deliver(r.account, "recovery");
            // Every device failed in a way worth retrying (push service unreachable):
            // keep the stage pending and try again later, across restarts too.
            const retry = res.devices > 0 && res.ok === 0 && res.transient > 0;
            // The request may have been closed while we were sending: never reopen it.
            if (retry) o.db.prepare(`UPDATE recovery_alerts SET next_try = ? WHERE id = ?`).run(now() + RECOVERY_ALERT_RETRY_S, r.id);
            else o.db.prepare(`UPDATE recovery_alerts SET stage_sent = MAX(stage_sent, ?), next_try = 0 WHERE id = ?`).run(stage, r.id);
          } catch (e) {
            o.log?.(`recovery alert failed: ${(e as Error).message}`);
          } finally {
            inflight.delete(r.id);
          }
        }),
      );
    },
  };
}
