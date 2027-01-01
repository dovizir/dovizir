/**
 * The log, sorted by sarraf in one pass. derive.ts answers a question about ONE
 * sarraf by reading the events it is given; asked about every sarraf, that is
 * the whole log once per sarraf. Given a sarraf's own part instead, the same
 * functions return the same answers, and all of them together cost one reading.
 */
import * as d from "./derive.js";
import type { IndexedEvent } from "./types.js";

const lc = (a: string | undefined) => (a ?? "").toLowerCase();
const USDT = 1_000_000n;

/** MemberRegistry.MIN_NEW_SARRAF_BACKING: with less than this a sarraf can take no customer. */
export const MIN_BACKING = 1n * USDT;

export interface SarrafLog {
  /** sarrafRegistry: certification, business approval, suspension. */
  registry: IndexedEvent[];
  /** reservePool: whatever changes its supply, and its redeem fees. */
  pool: IndexedEvent[];
  /** iouToken: transfers of its own tranche. */
  transfers: IndexedEvent[];
}

export interface SarrafLogs {
  /** As derive.knownSarrafs(): everyone who ever deposited, in that order. */
  known: string[];
  of(sarraf: string): SarrafLog;
  /** As derive.membersOf(). */
  members(sarraf: string): string[];
  /** As derive.sponsorOf(). */
  sponsor(member: string): string | undefined;
}

export function sarrafLogs(events: IndexedEvent[]): SarrafLogs {
  const logs = new Map<string, SarrafLog>();
  const tranches = new Map<string, IndexedEvent[]>();
  const known = new Set<string>();
  const home = new Map<string, string>();
  const at = (sarraf: string) => {
    let l = logs.get(sarraf);
    if (!l) logs.set(sarraf, (l = { registry: [], pool: [], transfers: [] }));
    return l;
  };
  for (const e of events) {
    switch (e.contract) {
      case "sarrafRegistry":
        if (e.args.sarraf) at(lc(e.args.sarraf)).registry.push(e);
        break;
      case "reservePool":
        if (e.event === "Migrated") {
          const from = lc(e.args.fromSarraf);
          const to = lc(e.args.toSarraf);
          at(from).pool.push(e);
          if (to !== from) at(to).pool.push(e);
        } else if (e.args.sarraf) {
          at(lc(e.args.sarraf)).pool.push(e);
          if (e.event === "Deposited") known.add(lc(e.args.sarraf));
        }
        break;
      case "iouToken": {
        if (e.event !== "TransferSingle") break;
        const list = tranches.get(e.args.id);
        if (list) list.push(e);
        else tranches.set(e.args.id, [e]);
        break;
      }
      case "memberRegistry":
        if (e.event === "MemberAdded") home.set(lc(e.args.member), lc(e.args.sarraf));
        else if (e.event === "MemberRehomed") home.set(lc(e.args.member), lc(e.args.toSarraf));
        else if (e.event === "MemberRemoved" || e.event === "MemberLeft") home.delete(lc(e.args.member));
        break;
    }
  }
  const members = new Map<string, string[]>();
  for (const [member, sarraf] of home) {
    const list = members.get(sarraf);
    if (list) list.push(member);
    else members.set(sarraf, [member]);
  }
  return {
    known: [...known],
    of(sarraf) {
      const l = logs.get(lc(sarraf));
      return { registry: l?.registry ?? [], pool: l?.pool ?? [], transfers: tranches.get(d.trancheIdOf(sarraf)) ?? [] };
    },
    members: (sarraf) => members.get(lc(sarraf)) ?? [],
    sponsor: (member) => home.get(lc(member)),
  };
}

/**
 * It never had {@link MIN_BACKING} in the pool and the registry has never
 * named it. One that had the money once, or was ever approved, certified or
 * suspended, is never "too small", whatever it holds now.
 */
export const belowMinimum = (log: SarrafLog, sarraf: string): boolean =>
  log.registry.length === 0 && d.supplyCheckpoints(log.pool, sarraf).every((c) => c.balance < MIN_BACKING);
