/**
 * The maintainer app's server side, put together: reads the chain's state,
 * runs the rules (maintainer-decisions.ts), keeps the decisions
 * (maintainer-store.ts), alerts (maintainer-alerts.ts) and serves them
 * (maintainer-routes.ts). It watches and prepares; it holds no key and sends
 * no transaction.
 *
 * Chain rules run after a completed sync pass, on the events of that pass.
 * Health and alerts run on a timer, so they work while the chain is unreachable.
 */
import { existsSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { eventsWithoutPayments, getLastBlock, lastEventTime, type DB } from "./db.js";
import { createMaintainerAlerter, type Roles } from "./maintainer-alerts.js";
import type { MaintainerChain } from "./maintainer-chain.js";
import {
  appealRule,
  businessRules,
  costClaimRule,
  gasRule,
  healthRule,
  suspiciousRule,
  type BusinessChange,
  type GasReading,
  type Health,
} from "./maintainer-decisions.js";
import { createRefusals, type RefusalChain, type RefusalsRead } from "./maintainer-refusals.js";
import { registerMaintainerRoutes, type MaintainerRouteDeps } from "./maintainer-routes.js";
import { initMaintainerSchema, openIds, reconcile, type RuleResult } from "./maintainer-store.js";
import { suspiciousInput, type FindSuspicious } from "./maintainer-suspicious.js";
import { opsFromEvents } from "./ops.js";
import type { PushService } from "./push.js";
import type { IndexedEvent } from "./types.js";

/** The rules read the whole log: not after every 2-second poll. */
export const EVALUATE_EVERY_S = 30;
/** A check must fail this long before it is called down. */
export const HEALTH_GRACE_S = 180;
/** No completed sync pass for this long, with the chain reachable: behind. */
export const SYNC_STALE_S = 300;
/** How far back the rules are given gas events. The longest window over them is 7 days and an hour. */
export const GAS_LOOKBACK_S = 8 * 86_400;
const ROLES_TTL_S = 10;

/** A function of a module that may not be there yet (undefined). "broken": it is there and cannot be used. */
export async function optional<T>(file: URL, name: string, warn: (m: string) => void): Promise<T | "broken" | undefined> {
  if (!existsSync(file)) return undefined;
  try {
    const f = ((await import(file.href)) as Record<string, unknown>)[name];
    if (typeof f === "function") return f as T;
    warn(`${name} is missing`);
  } catch (e) {
    warn(`${name} could not be loaded: ${(e as Error).message}`);
  }
  return "broken";
}

export interface GasSource {
  role: GasReading["role"];
  address: string;
  minimum: bigint;
  balance: () => Promise<bigint>;
}

export interface MaintainerDeps {
  db: DB;
  startBlock: bigint;
  reader: (req: { headers: Record<string, unknown> }) => string | null;
  maintainer: () => Promise<string | null>;
  /** Names this deployment: remembered addresses of another one are not used. */
  guard: string;
  chain: MaintainerChain;
  gas: () => GasSource[];
  /** Further services: resolves when up, rejects when not. */
  services?: Record<string, () => Promise<unknown>>;
  /** The watch rules. "broken", here and below: silence would look like safety, so it is reported. */
  findSuspicious?: FindSuspicious | "broken";
  /** Where the refused judges are read, for the watch rules; null where toman deals are off. */
  refusals?: RefusalChain | null;
  /** The sarrafs' public names, read once for a pass of the rules. */
  names?: () => (sarraf: string) => string | undefined;
  /** Approved sarrafs that changed their business details since. */
  businessChanges?: ((events: IndexedEvent[], now: number) => BusinessChange[]) | "broken";
  push?: Pick<PushService, "deliver">;
  collector?: MaintainerRouteDeps["collector"];
  dailyHour?: number;
  maxLag?: number;
  /** Wall clock, seconds. */
  now?: () => number;
  log?: (m: string) => void;
}

const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

export function mountMaintainer(app: FastifyInstance, deps: MaintainerDeps) {
  const { db, chain } = deps;
  const wall = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const log = deps.log ?? (() => {});
  const maxLag = deps.maxLag ?? 50;
  initMaintainerSchema(db);

  // ------------------------------------------------------------- roles

  // Remembered for ADDRESSING ALERTS only: after a restart with the chain
  // unreachable, "the chain is unreachable" must still reach somebody. Who may
  // read is always decided by what the chain says now.
  const rolesKey = `maintainer-roles:${deps.guard.toLowerCase()}`;
  const remembered = (): Roles => {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(rolesKey) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : { maintainer: null, approver: null };
  };
  let cached: { at: number; value: Promise<{ maintainer: string | null; approver: string | null | undefined }> } | null = null;
  const roles = () => {
    const t = wall();
    if (cached && t - cached.at < ROLES_TTL_S) return cached.value;
    const value = Promise.all([orNull(deps.maintainer()), chain.approver().catch(() => undefined)]).then(([maintainer, approver]) => {
      const was = remembered();
      const next: Roles = { maintainer: maintainer ?? was.maintainer, approver: approver === undefined ? was.approver : approver };
      if (JSON.stringify(next) !== JSON.stringify(was))
        db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(rolesKey, JSON.stringify(next));
      return { maintainer, approver };
    });
    cached = { at: t, value };
    return value;
  };

  // ------------------------------------------------------------- clock

  // `dueAt` is the contracts' time. A test chain can run ahead of our clock.
  let ahead = 0;
  const chainClock = () => wall() + ahead;

  // ------------------------------------------------------- chain rules

  const refusalReader = deps.refusals ? createRefusals(db, deps.refusals) : null;
  const noRefusals: RefusalsRead = { refusals: [], complete: true, failed: false };

  let evaluatedAt = -Infinity;
  let evaluating = false;
  /** The last run of the rules failed, or lacked something they need: nobody is watching. */
  let rulesBroken = false;

  async function evaluate(): Promise<void> {
    const find = deps.findSuspicious;
    let broken = find === "broken" || deps.businessChanges === "broken";
    const lastEvent = lastEventTime(db);
    const events = eventsWithoutPayments(db, lastEvent - GAS_LOOKBACK_S); // before any await: the finished pass, not half of the next one
    const open = openIds(db);
    const [headTime, who, refused] = await Promise.all([
      orNull(chain.headTime()),
      roles(),
      refusalReader && typeof find === "function" ? refusalReader.read() : noRefusals,
    ]);
    const t = Math.max(headTime ?? 0, lastEvent, wall());
    ahead = Math.max(0, t - wall());

    let changes: BusinessChange[] | null = [];
    if (deps.businessChanges) {
      try {
        changes = deps.businessChanges === "broken" ? null : deps.businessChanges(events, t);
      } catch (e) {
        changes = null;
        broken = true;
        log(`changed business details could not be read: ${(e as Error).name}`);
      }
    }
    const results: RuleResult[] = [
      ...businessRules(events, t, open, deps.names?.(), changes),
      appealRule(events, t, who.maintainer?.toLowerCase() ?? null),
    ];
    if (typeof find === "function") {
      if (refused.failed) {
        broken = true;
        log("the refused judges could not be read");
      }
      try {
        results.push(suspiciousRule(find, suspiciousInput(events, refused.refusals, t), refused.complete));
      } catch (e) {
        broken = true;
        log(`watch rules failed: ${(e as Error).name}`);
      }
    }

    // One unread value and the claims are left as they are.
    const claims = chain.claims && (await orNull(Promise.all([chain.claims.unsettled(), chain.claims.funds()])));
    if (claims) results.push(costClaimRule(claims[0], claims[1], t));

    const burn = BigInt(opsFromEvents(events, t).gas.burnPerDay);
    const readings = await Promise.all(
      deps.gas().map(async (g) => ({
        role: g.role,
        address: g.address,
        minimum: g.minimum,
        balance: await orNull(g.balance()),
        ...(g.role === "paymaster" ? { burnPerDay: burn } : {}),
      })),
    );
    results.push(gasRule(readings, open));
    reconcile(db, results, t, wall());
    rulesBroken = broken;
  }

  // ------------------------------------------------------------ health

  const alerter = deps.push
    ? createMaintainerAlerter({ db, push: deps.push, roles: remembered, now: wall, dailyHour: deps.dailyHour, log })
    : null;

  let lastSync = wall();
  const failingSince = new Map<string, number>();
  const services: Record<string, () => Promise<unknown>> = { chain: () => chain.head(), ...deps.services };

  async function health(): Promise<void> {
    const t = wall();
    const settled = await Promise.all(
      Object.entries(services).map(async ([name, check]) => {
        try {
          return { name, ok: true as const, value: await check() };
        } catch {
          return { name, ok: false as const };
        }
      }),
    );
    const failing = new Map(settled.map((s) => [s.name, !s.ok] as const));
    failing.set("rules", rulesBroken);
    const facts: Record<string, string> = {};
    const head = settled.find((s) => s.name === "chain")!;
    // Behind only means something while the chain itself answers.
    if (head.ok) {
      const lag = (head.value as bigint) - getLastBlock(db, deps.startBlock);
      facts.blocksBehind = (lag > 0n ? lag : 0n).toString();
      failing.set("sync", lag > BigInt(maxLag) || t - lastSync > SYNC_STALE_S);
    }
    const arriving = alerter?.arriving() ?? null;
    if (arriving !== null) failing.set("alerts", !arriving);
    const states: Record<string, { health: Health; facts?: Record<string, string> }> = { sync: { health: "unknown" }, alerts: { health: "unknown" } };
    for (const [name, bad] of failing) {
      if (!bad) failingSince.delete(name);
      else if (!failingSince.has(name)) failingSince.set(name, t);
      const since = failingSince.get(name);
      states[name] =
        since === undefined
          ? { health: "up" }
          : t - since < HEALTH_GRACE_S
            ? { health: "unknown" }
            : { health: "down", facts: { since: String(since), ...(name === "sync" ? facts : {}) } };
    }
    reconcile(db, [healthRule(states)], chainClock(), t);
  }

  // ------------------------------------------------------------ wiring

  // Not awaited: one unreachable phone must not hold up the next decision.
  const alert = () => void alerter?.tick();
  const failed = (what: string) => (e: unknown) => log(`${what} failed: ${(e as Error).name}`);

  registerMaintainerRoutes(app, { db, reader: deps.reader, roles, collector: deps.collector, now: chainClock, wall });

  let checking = false;
  return {
    /** After every completed sync pass. */
    async afterSync(): Promise<void> {
      lastSync = wall();
      if (evaluating || lastSync - evaluatedAt < EVALUATE_EVERY_S) return;
      evaluating = true;
      evaluatedAt = lastSync;
      await evaluate()
        .catch((e) => {
          rulesBroken = true;
          failed("decisions")(e);
        })
        .finally(() => (evaluating = false));
      alert();
    },
    /** Every minute. */
    async tick(): Promise<void> {
      if (checking) return;
      checking = true;
      await Promise.all([roles(), health()]).catch(failed("health")).finally(() => (checking = false));
      alert();
    },
  };
}
