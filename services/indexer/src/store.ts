/**
 * Read model: turns the persisted event log into the JSON the API and the desk
 * consume. All heavy lifting delegates to the pure functions in derive.ts.
 */
import { allEvents, type DB } from "./db.js";
import * as d from "./derive.js";
import { sarrafLogs } from "./sarraf-logs.js";
import type { IndexedEvent } from "./types.js";

export interface SarrafView {
  sarraf: string;
  trancheId: string;
  /** The tranche's hawala == the USDT the pool holds for it. */
  supply: string;
  /** The part the sarraf holds itself ("your hawala"). */
  held: string;
  /** supply − held. */
  withCustomers: string;
  certifiedOnChain: boolean;
  twab: string;
  /** The minimum this desk is judged by: the newcomers' one until it is certified. */
  certificationFloor: string;
  exitFloor: string;
  /** Certified, backed now at or above exitFloor and not suspended (SarrafRegistry.isLive). */
  live: boolean;
  /** A suspension announced or in force (public, with its reason). */
  suspension?: d.Suspension;
  /** Ever certified: a sarraf that never was is new. */
  everCertified: boolean;
  /** The business check in force (public, with the reason of a withdrawal). */
  business?: d.BusinessApproval;
  /** An announced rise of the minimum, if certified desks are not yet held to it. */
  pendingFloor?: { floor: string; newcomersAt: number; certifiedAt: number };
  certBand: d.CertBand;
  memberCount: number;
  members: string[];
  pnl: d.SarrafPnl;
  lastEventBlock: number;
}

/** `logs`, `floors`: worked out once from the same events, when asking about more than one. */
export function sarrafView(events: IndexedEvent[], sarraf: string, now: number, logs = sarrafLogs(events), floors = d.certificationFloors(events, d.chainNow(events, now))): SarrafView {
  const { registry, pool, transfers } = logs.of(sarraf);
  const supply = d.sarrafSupply(pool, sarraf);
  const held = d.heldBySarraf(transfers, sarraf);
  // TWAB reference clock: the later of wall-clock and the latest block time. On
  // a time-warped dev chain (anvil evm_increaseTime) block time runs ahead of
  // wall-clock, so the block clock is authoritative; on a real chain the two
  // coincide, and a genuinely idle chain lets wall-clock extend the last
  // balance forward (correct decay behaviour).
  const twabNow = d.chainNow(events, now);
  const certified = d.certStatus(registry, sarraf, twabNow);
  const floor = certified ? floors.certified : floors.entry;
  const exit = d.exitFloor(floors.certified);
  const twabValue = d.twab(d.supplyCheckpoints(pool, sarraf), twabNow);
  const members = logs.members(sarraf);
  const suspension = d.suspensionOf(registry, sarraf);
  const business = d.approvalOf(registry, sarraf, twabNow);
  const lastBlock = events.length ? events[events.length - 1].blockNumber : 0;
  return {
    sarraf: sarraf.toLowerCase(),
    trancheId: d.trancheIdOf(sarraf),
    supply: supply.toString(),
    held: held.toString(),
    withCustomers: (supply - held).toString(),
    certifiedOnChain: certified,
    twab: twabValue.toString(),
    certificationFloor: floor.toString(),
    exitFloor: exit.toString(),
    live: certified && supply >= exit && !(suspension && twabNow >= suspension.from),
    ...(suspension ? { suspension } : {}),
    everCertified: d.everCertified(registry, sarraf),
    ...(business ? { business } : {}),
    pendingFloor: floors.pending && { ...floors.pending, floor: floors.pending.floor.toString() },
    certBand: d.certBand(twabValue, floor),
    memberCount: members.length,
    members,
    pnl: d.sarrafPnl([...pool, ...transfers], sarraf),
    lastEventBlock: lastBlock,
  };
}

export interface MemberView {
  member: string;
  sponsor?: string;
  balances: Record<string, string>;
  totalBalance: string;
  history: Array<{
    txHash: string;
    blockNumber: number;
    blockTime: number;
    direction: "in" | "out";
    counterparty: string;
    trancheId: string;
    amount: string;
    /** Came through a seal (sealed-activity.ts). */
    sealed?: boolean;
  }>;
}

/** `told`: the events as the history should tell them (sealed-activity.ts). */
export function memberView(events: IndexedEvent[], member: string, told = events): MemberView {
  const m = member.toLowerCase();
  const balances = d.memberBalances(events, member);
  let total = 0n;
  for (const v of Object.values(balances)) total += BigInt(v);
  const history: MemberView["history"] = [];
  for (const e of told) {
    if (e.contract !== "iouToken" || e.event !== "TransferSingle") continue;
    const from = (e.args.from ?? "").toLowerCase();
    const to = (e.args.to ?? "").toLowerCase();
    if (from !== m && to !== m) continue;
    history.push({
      txHash: e.txHash,
      blockNumber: e.blockNumber,
      blockTime: e.blockTime,
      direction: to === m ? "in" : "out",
      counterparty: to === m ? from : to,
      trancheId: e.args.id,
      amount: e.args.value,
      ...(e.args.sealed ? { sealed: true } : {}),
    });
  }
  return {
    member: m,
    sponsor: d.sponsorOf(events, member),
    balances,
    totalBalance: total.toString(),
    history,
  };
}

export interface Snapshot {
  chainHeadBlock: number;
  eventCount: number;
  stats: d.NetworkStats;
  sarrafs: SarrafView[];
}

/** The desk's one-shot payload: network stats + every known sarraf's book. */
export function snapshot(db: DB, now: number): Snapshot {
  const events = allEvents(db);
  const logs = sarrafLogs(events);
  const floors = d.certificationFloors(events, d.chainNow(events, now));
  const sarrafs = logs.known.map((s) => sarrafView(events, s, now, logs, floors));
  const lastBlock = events.length ? events[events.length - 1].blockNumber : 0;
  return {
    chainHeadBlock: lastBlock,
    eventCount: events.length,
    stats: d.networkStats(events, now),
    sarrafs,
  };
}
