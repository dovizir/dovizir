/**
 * The maintainer app's decisions, kept in sqlite.
 *
 * Rules (maintainer-decisions.ts) say which decisions the chain calls for right
 * now; reconcile() opens what is new and closes what the chain no longer asks
 * for. Nothing else closes one: no route, no acknowledgement, no evidence.
 * A rule that could not read what it needs touches nothing.
 *
 * Evidence comes from outside (the collector) and is kept apart from `facts`,
 * so a later pass of the rules never overwrites it.
 */
import {
  decisionId,
  MAINTAINER_EVIDENCE_LIMITS,
  type MaintainerDecision,
  type MaintainerDecisionKind,
  type MaintainerEvidence,
  type MaintainerUrgency,
} from "@dovizir/sdk";
import type { DB } from "./db.js";

/** Between two alerts of one decision, and after a reopening. */
export const ALERT_REPEAT_S = 600;
export const CLOSED_LISTED = 200;

/** A decision a rule wants open. */
export interface Wanted {
  kind: MaintainerDecisionKind;
  urgency: MaintainerUrgency;
  subject: string | null;
  ref: string;
  facts: Record<string, string>;
  dueAt: number | null;
}

export interface RuleResult {
  /** Which decisions this pass could judge: an open one it judges and does not want is closed. */
  judges: (d: Pick<Wanted, "kind" | "subject" | "ref">) => boolean;
  wanted: Wanted[];
  /** Closed only after somebody acknowledged it: a pattern that ended unseen is still shown. It is news again when it returns, or outgrows what was seen. */
  untilSeen?: boolean;
}

interface Row {
  id: string;
  kind: MaintainerDecisionKind;
  urgency: MaintainerUrgency;
  subject: string | null;
  ref: string;
  facts: string;
  evidence: string;
  recommendation: MaintainerDecision["recommendation"];
  opened_at: number;
  due_at: number | null;
  acknowledged_at: number | null;
  closed_at: number | null;
  ended_at: number | null;
  known_facts: string | null;
}

export function initMaintainerSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS maintainer_decisions (
      id              TEXT PRIMARY KEY,
      kind            TEXT NOT NULL,
      urgency         TEXT NOT NULL,
      subject         TEXT,
      ref             TEXT NOT NULL,
      facts           TEXT NOT NULL,
      evidence        TEXT NOT NULL DEFAULT '[]',
      recommendation  TEXT,
      opened_at       INTEGER NOT NULL,
      due_at          INTEGER,
      acknowledged_at INTEGER,
      closed_at       INTEGER,
      -- the alert schedule (maintainer-alerts.ts), in wall-clock seconds
      alerts          INTEGER NOT NULL DEFAULT 0,
      next_alert      INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS maintainer_decisions_open ON maintainer_decisions(closed_at, urgency);
    CREATE TABLE IF NOT EXISTS maintainer_daily (account TEXT PRIMARY KEY, day INTEGER NOT NULL);
  `);
  const has = new Set((db.prepare("PRAGMA table_info(maintainer_decisions)").all() as { name: string }[]).map((c) => c.name));
  // ended_at: an untilSeen decision whose pattern is over, still shown.
  // known_facts: the facts people were last told, or said they had seen.
  for (const c of ["ended_at INTEGER", "known_facts TEXT"])
    if (!has.has(c.split(" ")[0])) db.exec(`ALTER TABLE maintainer_decisions ADD COLUMN ${c}`);
}

export function openIds(db: DB): Set<string> {
  const rows = db.prepare(`SELECT id FROM maintainer_decisions WHERE closed_at IS NULL`).all() as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/** The size of a watched pattern, by rule (maintainer-rules.ts): the first of these its facts have. */
const SIZES = ["amount", "wei", "accounts", "deals", "refusers"];
const whole = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? BigInt(v) : null);

/** Twice the size people know of, or half of what was left then is gone as well: that is news again. */
export function outgrown(known: Record<string, string>, now: Record<string, string>): boolean {
  const size = SIZES.find((k) => whole(now[k]) !== null);
  const was = size ? whole(known[size]) : null;
  if (size && was && whole(now[size])! >= 2n * was) return true;
  const [before, after] = [whole(known.sharePct), whole(now.sharePct)];
  return before !== null && after !== null && before < 100n && (100n - after) * 2n <= 100n - before;
}

/** `at`: the chain's clock, for what people read. `wall`: ours, for the alert schedule. */
export function reconcile(db: DB, results: RuleResult[], at: number, wall: number): { opened: number; closed: number } {
  const get = db.prepare(`SELECT * FROM maintainer_decisions WHERE id = ?`);
  const insert = db.prepare(
    `INSERT INTO maintainer_decisions (id, kind, urgency, subject, ref, facts, known_facts, opened_at, due_at, next_alert)
     VALUES (@id, @kind, @urgency, @subject, @ref, @facts, @facts, @at, @dueAt, @wall)`,
  );
  // The same situation again: old evidence and an old "seen" do not answer it.
  // The next alert keeps its distance from the last one, so a situation that
  // comes and goes cannot ring more often than one that stays.
  const reopen = db.prepare(
    `UPDATE maintainer_decisions SET urgency = @urgency, facts = @facts, known_facts = @facts, due_at = @dueAt, opened_at = @at, closed_at = NULL, ended_at = NULL,
       acknowledged_at = NULL, evidence = '[]', recommendation = NULL, alerts = 0, next_alert = MAX(next_alert, @wall) WHERE id = @id`,
  );
  const update = db.prepare(`UPDATE maintainer_decisions SET urgency = @urgency, known_facts = COALESCE(known_facts, facts), facts = @facts, due_at = @dueAt WHERE id = @id`);
  // It was seen as routine; that it became urgent is news. So is a pattern that outgrew what was seen.
  const escalate = db.prepare(
    `UPDATE maintainer_decisions SET urgency = 'urgent', facts = @facts, known_facts = @facts, due_at = @dueAt, acknowledged_at = NULL, alerts = 0,
       next_alert = MAX(next_alert, @wall) WHERE id = @id`,
  );
  const end = db.prepare(`UPDATE maintainer_decisions SET ended_at = ? WHERE id = ? AND ended_at IS NULL`);
  const close = db.prepare(`UPDATE maintainer_decisions SET closed_at = ? WHERE id = ?`);
  const out = { opened: 0, closed: 0 };
  db.transaction(() => {
    const open = db.prepare(`SELECT * FROM maintainer_decisions WHERE closed_at IS NULL`).all() as Row[];
    for (const r of results) {
      const keep = new Set<string>();
      for (const w of r.wanted) {
        const id = decisionId(w.kind, w.subject, w.ref);
        keep.add(id);
        const p = { ...w, id, subject: w.subject?.toLowerCase() ?? null, facts: JSON.stringify(w.facts), at, wall };
        const row = get.get(id) as Row | undefined;
        if (!row) insert.run(p);
        else if (row.closed_at !== null || row.ended_at !== null) reopen.run(p);
        else {
          const grew = r.untilSeen && outgrown(JSON.parse(row.known_facts ?? row.facts), w.facts);
          (w.urgency === "urgent" && (row.urgency === "routine" || grew) ? escalate : update).run(p);
          continue;
        }
        out.opened++;
      }
      for (const row of open) {
        if (keep.has(row.id) || !r.judges(row)) continue;
        if (r.untilSeen && row.acknowledged_at === null) {
          end.run(at, row.id);
          continue;
        }
        close.run(at, row.id);
        out.closed++;
      }
    }
  })();
  return out;
}

function toDecision(r: Row): MaintainerDecision {
  return {
    id: r.id,
    kind: r.kind,
    urgency: r.urgency,
    subject: r.subject as MaintainerDecision["subject"],
    ref: r.ref,
    facts: JSON.parse(r.facts),
    evidence: JSON.parse(r.evidence),
    recommendation: r.recommendation,
    openedAt: r.opened_at,
    dueAt: r.due_at,
    acknowledgedAt: r.acknowledged_at,
    closedAt: r.closed_at,
  };
}

/** Open: urgent first, then what is due soonest, then oldest. Closed: the last ones. */
export function listDecisions(db: DB, state: "open" | "closed", kinds: readonly MaintainerDecisionKind[]): MaintainerDecision[] {
  const marks = kinds.map(() => "?").join(",");
  const rows =
    state === "open"
      ? db
          .prepare(
            `SELECT * FROM maintainer_decisions WHERE closed_at IS NULL AND kind IN (${marks})
             ORDER BY urgency = 'urgent' DESC, due_at IS NULL, due_at, opened_at, id`,
          )
          .all(...kinds)
      : db
          .prepare(`SELECT * FROM maintainer_decisions WHERE closed_at IS NOT NULL AND kind IN (${marks}) ORDER BY closed_at DESC, id LIMIT ?`)
          .all(...kinds, CLOSED_LISTED);
  return (rows as Row[]).map(toDecision);
}

export function getDecision(db: DB, id: string): MaintainerDecision | null {
  const row = db.prepare(`SELECT * FROM maintainer_decisions WHERE id = ?`).get(id) as Row | undefined;
  return row ? toDecision(row) : null;
}

/** Keeps the first time. */
export function acknowledge(db: DB, id: string, at: number): void {
  db.prepare(`UPDATE maintainer_decisions SET acknowledged_at = ?, known_facts = facts WHERE id = ? AND acknowledged_at IS NULL AND closed_at IS NULL`).run(at, id);
}

/** Adds to an OPEN decision; a check of the same name is replaced. */
export function addEvidence(
  db: DB,
  id: string,
  evidence: MaintainerEvidence[],
  recommendation: MaintainerDecision["recommendation"],
): "ok" | "not-open" | "full" {
  return db.transaction(() => {
    const row = db.prepare(`SELECT evidence FROM maintainer_decisions WHERE id = ? AND closed_at IS NULL`).get(id) as
      | { evidence: string }
      | undefined;
    if (!row) return "not-open";
    const byCheck = new Map((JSON.parse(row.evidence) as MaintainerEvidence[]).map((e) => [e.check, e]));
    for (const e of evidence) byCheck.set(e.check, e);
    if (byCheck.size > MAINTAINER_EVIDENCE_LIMITS.perDecision) return "full";
    db.prepare(`UPDATE maintainer_decisions SET evidence = ?, recommendation = ? WHERE id = ?`).run(
      JSON.stringify([...byCheck.values()]),
      recommendation,
      id,
    );
    return "ok";
  })();
}
