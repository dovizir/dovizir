/**
 * Alerts of the maintainer app, over the existing web push.
 *
 * Urgent: at once, then every 10 minutes until acknowledged or closed, at most
 * 12 times. Routine: one summary a day, at a fixed hour (or as soon as the
 * server is back), while something waits. An urgent one that was never
 * acknowledged after its 12 alerts joins the daily summary.
 *
 * What leaves the box is a push type and nothing else (push.ts): no kind, no
 * name, no amount, no address. Several urgent decisions make one push.
 *
 * Durable: count and next time live with the decision. Both are written BEFORE
 * the send, so a crash or a restart in the middle cannot repeat it at once (it
 * comes 10 minutes later); the daily summary is marked after it, so a restart
 * in the middle repeats that one rather than losing the day. An urgent alert
 * that reached no device is given back, so an unreachable push service, a phone
 * that refuses it or one not signed up yet costs none of the 12. That alerts do
 * not arrive is a decision of its own (maintainer.ts: the service `alerts`).
 */
import { BUSINESS_DECISION_KINDS, MAINTAINER_DECISION_KINDS, type MaintainerDecisionKind } from "@dovizir/sdk";
import type { DB } from "./db.js";
import { ALERT_REPEAT_S } from "./maintainer-store.js";
import type { DeliveryResult, PushService } from "./push.js";

export const MAX_ALERTS = 12;
/** However many decisions open, one person gets at most one urgent push a minute. */
export const MIN_GAP_S = 60;
const DAY = 86_400;

export interface Roles {
  maintainer: string | null;
  /** Decides the business checks; null: nobody is named, the maintainer hears about them. */
  approver: string | null;
}

/** Who is told about (and may acknowledge) which kinds. */
export function decidesKinds(roles: Roles): Map<string, MaintainerDecisionKind[]> {
  const out = new Map<string, MaintainerDecisionKind[]>();
  for (const kind of MAINTAINER_DECISION_KINDS) {
    const who = BUSINESS_DECISION_KINDS.includes(kind) ? roles.approver ?? roles.maintainer : roles.maintainer;
    if (who) out.set(who.toLowerCase(), [...(out.get(who.toLowerCase()) ?? []), kind]);
  }
  return out;
}

/** MAINTAINER_DAILY_HOUR_UTC, or 6 (the morning in Iran) when it is not an hour. */
export const dailyHour = (env: string | undefined): number => (/^([01]?\d|2[0-3])$/.test(env?.trim() ?? "") ? Number(env) : 6);

/** At least one device took it. Otherwise it is worth trying again: the person may sign a device up. */
const arrived = (r: DeliveryResult) => r.ok > 0;

export function createMaintainerAlerter(o: {
  db: DB;
  push: Pick<PushService, "deliver">;
  roles: () => Roles;
  now?: () => number;
  /** Hour of the day (UTC) from which the daily summary goes out. */
  dailyHour?: number;
  log?: (m: string) => void;
}): { tick(): Promise<void>; arriving(): boolean | null } {
  const { db } = o;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const hour = o.dailyHour ?? dailyHour(undefined);
  const lastUrgent = new Map<string, number>();
  const dailyInFlight = new Set<string>();
  /** How the last alert of each person went. */
  const last = new Map<string, boolean>();
  const send = async (account: string, type: "maintainer-urgent" | "maintainer-daily") => {
    const ok = arrived(await o.push.deliver(account, type));
    last.set(account, ok);
    return ok;
  };

  async function urgent(account: string, kinds: MaintainerDecisionKind[]) {
    const t = now();
    if (t - (lastUrgent.get(account) ?? -Infinity) < MIN_GAP_S) return;
    const due = db
      .prepare(
        `SELECT id, alerts FROM maintainer_decisions WHERE closed_at IS NULL AND acknowledged_at IS NULL AND urgency = 'urgent'
           AND alerts < ? AND next_alert <= ? AND kind IN (${kinds.map(() => "?").join(",")})`,
      )
      .all(MAX_ALERTS, t, ...kinds) as { id: string; alerts: number }[];
    if (!due.length) return;
    lastUrgent.set(account, t);
    const claim = db.prepare(`UPDATE maintainer_decisions SET alerts = alerts + 1, next_alert = ? WHERE id = ?`);
    db.transaction(() => due.forEach((d) => claim.run(t + ALERT_REPEAT_S, d.id)))();
    if (await send(account, "maintainer-urgent")) return;
    // Only if nothing reset the count meanwhile.
    const back = db.prepare(`UPDATE maintainer_decisions SET alerts = alerts - 1 WHERE id = ? AND alerts = ?`);
    db.transaction(() => due.forEach((d) => back.run(d.id, d.alerts + 1)))();
  }

  async function daily(account: string, kinds: MaintainerDecisionKind[]) {
    if (dailyInFlight.has(account)) return;
    const day = Math.floor((now() - hour * 3600) / DAY);
    const sent = db.prepare(`SELECT day FROM maintainer_daily WHERE account = ?`).get(account) as { day: number } | undefined;
    if (sent && sent.day >= day) return;
    const waiting = db
      .prepare(
        `SELECT 1 FROM maintainer_decisions WHERE closed_at IS NULL AND acknowledged_at IS NULL AND (urgency = 'routine' OR alerts >= ?)
           AND next_alert <= ? AND kind IN (${kinds.map(() => "?").join(",")}) LIMIT 1`,
      )
      .get(MAX_ALERTS, day * DAY + hour * 3600, ...kinds); // waiting since before today's hour (next_alert: when it opened, or its last alert + 10 min)
    if (!waiting) return;
    dailyInFlight.add(account);
    try {
      if (!(await send(account, "maintainer-daily"))) return;
      db.prepare(`INSERT INTO maintainer_daily (account, day) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET day = excluded.day`).run(account, day);
    } finally {
      dailyInFlight.delete(account);
    }
  }

  return {
    /** Whether everybody's last alert reached a device; null while none was sent. */
    arriving() {
      const known = [...decidesKinds(o.roles()).keys()].flatMap((a) => last.get(a) ?? []);
      return known.length ? known.every(Boolean) : null;
    },
    async tick() {
      await Promise.all(
        [...decidesKinds(o.roles())].flatMap(([account, kinds]) =>
          [urgent, daily].map((f) => f(account, kinds).catch((e) => o.log?.(`maintainer alert failed: ${(e as Error).name}`))),
        ),
      );
    },
  };
}
