/**
 * Pure derivation logic — no chain, no DB, no I/O.
 *
 * Every function here takes plain decoded events (or synthetic fixtures) and
 * returns derived state. This is the layer the Vitest suite exercises so the
 * money-math (coverage, credit headroom, fee split, TWAB) is provable without
 * a live node.
 *
 * Tranche identity mirrors the on-chain rule: trancheId = uint256(uint160(sarraf)).
 */
import type { Checkpoint, IndexedEvent } from "./types.js";

export const BPS_DENOMINATOR = 10_000n;
/** SarrafRegistry.DEFAULT_FLOOR: the certification minimum until a FloorChanged event. */
export const DEFAULT_FLOOR = 5_000_000_000n;
export const EXIT_BPS = 9_000n; // 90% of floor — decertification band (hysteresis)
export const TWAB_WINDOW = 7 * 24 * 3600; // 7 days, seconds

function lc(a: string | undefined): string {
  return (a ?? "").toLowerCase();
}

/** uint256(uint160(sarraf)) as a decimal string, matching IOU token ids. */
export function trancheIdOf(sarraf: string): string {
  return BigInt(sarraf.toLowerCase()).toString(10);
}

/** Inverse: an IOU token id back to the issuing sarraf address (lowercased). */
export function sarrafOfTranche(id: string): string {
  return ("0x" + BigInt(id).toString(16).padStart(40, "0")).toLowerCase();
}

// ---------------------------------------------------------------- per-sarraf

/**
 * One sarraf's tranche supply, which is also the USDT the pool holds for it:
 * deposit mints (less the issuance fee), redeem burns, migrate moves between
 * tranches. Mirrors ReservePool's single number; handing hawala to a customer
 * (Issued / a transfer) does not change it.
 */
export function sarrafSupply(events: IndexedEvent[], sarraf: string): bigint {
  return supplyCheckpoints(events, sarraf).at(-1)?.balance ?? 0n;
}

/** The part of its own tranche a sarraf holds itself; the rest is with others. */
export function heldBySarraf(events: IndexedEvent[], sarraf: string): bigint {
  return memberBalance(events, sarraf, trancheIdOf(sarraf));
}

// ------------------------------------------------------------------- P&L

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * A transfer of a sarraf's own tranche out of (sent) or back into (returned)
 * its wallet. Mints and burns are deposits and redemptions, not either.
 */
export function ownTransfer(
  e: IndexedEvent,
  sarraf: string,
): { direction: "sent" | "returned"; counterparty: string; amount: bigint } | null {
  const s = lc(sarraf);
  if (e.contract !== "iouToken" || e.event !== "TransferSingle" || e.args.id !== trancheIdOf(s)) return null;
  const from = lc(e.args.from);
  const to = lc(e.args.to);
  const amount = BigInt(e.args.value);
  if (from === to || from === ZERO || to === ZERO || amount === 0n) return null;
  if (from === s) return { direction: "sent", counterparty: to, amount };
  if (to === s) return { direction: "returned", counterparty: from, amount };
  return null;
}

export interface SarrafPnl {
  sarraf: string;
  depositVolume: string;
  /** Own hawala handed to others, by any path. */
  sentVolume: string;
  /** Own hawala that came back to the sarraf. */
  returnedVolume: string;
  redemptionVolume: string;
  /** Total fees this sarraf's redemptions paid to the cost treasury. */
  feesGenerated: string;
  /** Effective fee bps against redemption volume (spread proxy). */
  spreadBps: number;
  redemptionCount: number;
}

/** Act-2 yardstick: profitability instrumentation reduced from a sarraf's events. */
export function sarrafPnl(events: IndexedEvent[], sarraf: string): SarrafPnl {
  const s = lc(sarraf);
  let depositVolume = 0n;
  let sentVolume = 0n;
  let returnedVolume = 0n;
  let redemptionVolume = 0n;
  let feesGenerated = 0n;
  let redemptionCount = 0;
  for (const e of events) {
    const moved = ownTransfer(e, s);
    if (moved?.direction === "sent") sentVolume += moved.amount;
    else if (moved) returnedVolume += moved.amount;
    if (e.contract !== "reservePool") continue;
    if (e.event === "Deposited" && lc(e.args.sarraf) === s) {
      depositVolume += BigInt(e.args.amount);
    } else if (e.event === "Redeemed" && lc(e.args.sarraf) === s) {
      redemptionVolume += BigInt(e.args.amount);
      feesGenerated += BigInt(e.args.fee);
      redemptionCount += 1;
    }
  }
  const spreadBps =
    redemptionVolume === 0n
      ? 0
      : Number((feesGenerated * 10_000n) / redemptionVolume);
  return {
    sarraf: s,
    depositVolume: depositVolume.toString(),
    sentVolume: sentVolume.toString(),
    returnedVolume: returnedVolume.toString(),
    redemptionVolume: redemptionVolume.toString(),
    feesGenerated: feesGenerated.toString(),
    spreadBps,
    redemptionCount,
  };
}

// ---------------------------------------------------------------- members

/** Set of member addresses homed at a sarraf (MemberAdded/MemberRehomed aware;
 *  MemberRemoved by the sarraf and MemberLeft by the member both end it). */
export function membersOf(events: IndexedEvent[], sarraf: string): string[] {
  const s = lc(sarraf);
  const home = new Map<string, string>();
  for (const e of events) {
    if (e.contract !== "memberRegistry") continue;
    if (e.event === "MemberAdded") {
      home.set(lc(e.args.member), lc(e.args.sarraf));
    } else if (e.event === "MemberRehomed") {
      home.set(lc(e.args.member), lc(e.args.toSarraf));
    } else if (e.event === "MemberRemoved" || e.event === "MemberLeft") {
      home.delete(lc(e.args.member));
    }
  }
  return [...home.entries()].filter(([, h]) => h === s).map(([m]) => m);
}

/** Latest sponsoring sarraf for a member (undefined if none / removed). */
export function sponsorOf(events: IndexedEvent[], member: string): string | undefined {
  const m = lc(member);
  let sponsor: string | undefined;
  for (const e of events) {
    if (e.contract !== "memberRegistry") continue;
    if (e.event === "MemberAdded" && lc(e.args.member) === m) sponsor = lc(e.args.sarraf);
    else if (e.event === "MemberRehomed" && lc(e.args.member) === m) sponsor = lc(e.args.toSarraf);
    else if ((e.event === "MemberRemoved" || e.event === "MemberLeft") && lc(e.args.member) === m) sponsor = undefined;
  }
  return sponsor;
}

/** Net IOU balance of a holder in a given tranche, from TransferSingle logs. */
export function memberBalance(events: IndexedEvent[], holder: string, trancheId: string): bigint {
  const h = lc(holder);
  let bal = 0n;
  for (const e of events) {
    if (e.contract !== "iouToken" || e.event !== "TransferSingle") continue;
    if (e.args.id !== trancheId) continue;
    const v = BigInt(e.args.value);
    if (lc(e.args.to) === h) bal += v;
    if (lc(e.args.from) === h) bal -= v;
  }
  return bal;
}

/** All non-zero tranche balances for a holder → { trancheId: balance }. */
export function memberBalances(events: IndexedEvent[], holder: string): Record<string, string> {
  const h = lc(holder);
  const bals = new Map<string, bigint>();
  for (const e of events) {
    if (e.contract !== "iouToken" || e.event !== "TransferSingle") continue;
    const v = BigInt(e.args.value);
    if (lc(e.args.to) === h) bals.set(e.args.id, (bals.get(e.args.id) ?? 0n) + v);
    if (lc(e.args.from) === h) bals.set(e.args.id, (bals.get(e.args.id) ?? 0n) - v);
  }
  const out: Record<string, string> = {};
  for (const [id, bal] of bals) if (bal !== 0n) out[id] = bal.toString();
  return out;
}

// ------------------------------------------------------------------ TWAB + floor

/**
 * Time-weighted average backing over the trailing `window`, from an ordered
 * checkpoint series. Mirrors SarrafRegistry's integral: a constant balance held
 * across the full window returns exactly that balance.
 */
export function twab(
  checkpoints: Checkpoint[],
  now: number,
  window: number = TWAB_WINDOW,
): bigint {
  if (checkpoints.length === 0) return 0n;
  const cps = [...checkpoints].sort((a, b) => a.timestamp - b.timestamp);
  const windowStart = now > window ? now - window : 0;
  const cumEnd = cumulativeAt(cps, now);
  const cumStart = cumulativeAt(cps, windowStart);
  return (cumEnd - cumStart) / BigInt(window);
}

/** ∫ balance·dt from the first checkpoint up to `ts`. */
function cumulativeAt(cps: Checkpoint[], ts: number): bigint {
  if (ts <= cps[0].timestamp) return 0n;
  let cum = 0n;
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    if (cp.timestamp >= ts) break;
    const next = i + 1 < cps.length ? Math.min(cps[i + 1].timestamp, ts) : ts;
    cum += cp.balance * BigInt(next - cp.timestamp);
  }
  return cum;
}

/** Supply checkpoints for a sarraf (the TWAB input), ordered by block time. */
export function supplyCheckpoints(events: IndexedEvent[], sarraf: string): Checkpoint[] {
  const s = lc(sarraf);
  const cps: Checkpoint[] = [];
  let bal = 0n;
  for (const e of events) {
    if (e.contract !== "reservePool") continue;
    let changed = false;
    if (e.event === "Deposited" && lc(e.args.sarraf) === s) {
      bal += BigInt(e.args.amount);
      changed = true;
    } else if (e.event === "Redeemed" && lc(e.args.sarraf) === s) {
      bal -= BigInt(e.args.amount);
      changed = true;
    } else if (e.event === "IssuanceFeeCharged" && lc(e.args.sarraf) === s) {
      bal -= BigInt(e.args.fee);
      changed = true;
    } else if (e.event === "Migrated") {
      if (lc(e.args.fromSarraf) === s) {
        bal -= BigInt(e.args.amount);
        changed = true;
      }
      if (lc(e.args.toSarraf) === s) {
        bal += BigInt(e.args.amount);
        changed = true;
      }
    }
    if (changed) cps.push({ timestamp: e.blockTime, balance: bal });
  }
  return cps;
}

/** Network supply = all USDT in the pool. */
export function totalDeposits(events: IndexedEvent[]): bigint {
  let total = 0n;
  for (const e of events) {
    if (e.contract !== "reservePool") continue;
    if (e.event === "Deposited") total += BigInt(e.args.amount);
    else if (e.event === "Redeemed") total -= BigInt(e.args.amount);
    else if (e.event === "IssuanceFeeCharged") total -= BigInt(e.args.fee);
  }
  return total;
}

export interface CertificationFloors {
  /** SarrafRegistry.floor(): what a newcomer must average. */
  entry: bigint;
  /** SarrafRegistry.certifiedFloor(): what a certified sarraf is held to. */
  certified: bigint;
  /** A rise that certified sarrafs are not yet held to; times in unix seconds. */
  pending?: { floor: bigint; newcomersAt: number; certifiedAt: number };
}

/**
 * The certification minimum at `now`, replayed from FloorChanged(floor,
 * newcomersAt, certifiedAt): a lowering has both times equal to its block, a
 * rise has them in the future (SarrafRegistry.setFloor).
 */
export function certificationFloors(events: IndexedEvent[], now: number): CertificationFloors {
  let base = DEFAULT_FLOOR;
  let next: CertificationFloors["pending"];
  for (const e of events) {
    if (e.contract !== "sarrafRegistry" || e.event !== "FloorChanged") continue;
    const floor = BigInt(e.args.floor);
    const newcomersAt = Number(e.args.newcomersAt);
    const certifiedAt = Number(e.args.certifiedAt);
    if (newcomersAt === certifiedAt) {
      base = floor;
      next = undefined;
    } else {
      if (next && e.blockTime >= next.certifiedAt) base = next.floor;
      next = { floor, newcomersAt, certifiedAt };
    }
  }
  if (next && now >= next.certifiedAt) return { entry: next.floor, certified: next.floor };
  const entry = next && now >= next.newcomersAt ? next.floor : base;
  return { entry, certified: base, pending: next };
}

/** 90%-of-floor decertification band (hysteresis lower edge). */
export function exitFloor(floor: bigint): bigint {
  return (floor * EXIT_BPS) / BPS_DENOMINATOR;
}

export type CertBand = "certified" | "at-risk" | "below-floor";

/**
 * Classify a sarraf against the 100/90 hysteresis bands using its TWAB.
 *  - twab >= floor            → certified (comfortably above the entry line)
 *  - exitFloor <= twab < floor → at-risk (inside the hysteresis band)
 *  - twab < exitFloor          → below-floor (decertification territory)
 */
export function certBand(twabValue: bigint, floor: bigint): CertBand {
  if (twabValue >= floor) return "certified";
  if (twabValue >= exitFloor(floor)) return "at-risk";
  return "below-floor";
}

/**
 * Every sarraf currently certified per Certified/Decertified events (whoever
 * triggered them: evaluate() or, since audit D-B, the maintainer's evaluateFor()).
 * The migrate picker reads isAccepting live on top of this list; the
 * accepting flag emits no event.
 */
export function certifiedSarrafs(events: IndexedEvent[], now = Math.floor(Date.now() / 1000)): string[] {
  const seen = new Set<string>();
  for (const e of events)
    if (e.contract === "sarrafRegistry" && e.event === "Certified") seen.add(lc(e.args.sarraf));
  return [...seen].filter((s) => certStatus(events, s, now));
}

/** The business check behind a certification; times in unix seconds. */
export interface BusinessApproval {
  /** When the business was last checked. */
  approvedAt: number;
  /** A withdrawal: the approval (and the certification) ends at `endsAt`. */
  endsAt?: number;
  reason?: string;
}

/** From BusinessApproved / BusinessApprovalWithdrawn: the approval in force at `now`, if any. */
export function approvalOf(events: IndexedEvent[], sarraf: string, now: number): BusinessApproval | undefined {
  const s = lc(sarraf);
  let a: BusinessApproval | undefined;
  for (const e of events) {
    if (e.contract !== "sarrafRegistry") continue;
    if (e.event !== "BusinessApproved" && e.event !== "BusinessApprovalWithdrawn") continue;
    if (lc(e.args.sarraf) !== s) continue;
    if (e.event === "BusinessApproved") a = { approvedAt: Number(e.args.at) };
    else if (a) a = { ...a, endsAt: Number(e.args.from), reason: String(e.args.reason) };
  }
  return a && a.endsAt !== undefined && now >= a.endsAt ? undefined : a;
}

/** Whether the sarraf was ever certified: one that never was is NEW. */
export function everCertified(events: IndexedEvent[], sarraf: string): boolean {
  const s = lc(sarraf);
  return events.some((e) => e.contract === "sarrafRegistry" && e.event === "Certified" && lc(e.args.sarraf) === s);
}

/**
 * Whose small limits `account` shares: its sarraf (the last one, if it left;
 * itself, if it never had one) when that has never been certified. Null = the
 * normal limits. Anybody can become a sarraf and add members.
 */
export function newSarrafOf(events: IndexedEvent[], account: string): string | null {
  const m = lc(account);
  let sarraf = m;
  for (const e of events) {
    if (e.contract !== "memberRegistry") continue;
    if (e.event === "MemberAdded" && lc(e.args.member) === m) sarraf = lc(e.args.sarraf);
    else if (e.event === "MemberRehomed" && lc(e.args.member) === m) sarraf = lc(e.args.toSarraf);
  }
  return everCertified(events, m) || everCertified(events, sarraf) ? null : sarraf;
}

/** A suspension that is announced or in force; `from` in unix seconds. */
export interface Suspension {
  from: number;
  reason: string;
}

/** From SuspensionAnnounced / SuspensionLifted: the one that stands, if any. */
export function suspensionOf(events: IndexedEvent[], sarraf: string): Suspension | undefined {
  const s = lc(sarraf);
  let standing: Suspension | undefined;
  for (const e of events) {
    if (e.contract !== "sarrafRegistry") continue;
    if (e.event !== "SuspensionAnnounced" && e.event !== "SuspensionLifted") continue;
    if (lc(e.args.sarraf) !== s) continue;
    standing = e.event === "SuspensionAnnounced" ? { from: Number(e.args.from), reason: String(e.args.reason) } : undefined;
  }
  return standing;
}

/**
 * SarrafRegistry.isCertified at the later of `now` and the latest block, from
 * Certified/Decertified events. A withdrawn business approval ends the
 * certification at its date, before any event says so.
 */
export function certStatus(events: IndexedEvent[], sarraf: string, now = Math.floor(Date.now() / 1000)): boolean {
  const s = lc(sarraf);
  let certified = false;
  let endsAt = 0;
  for (const e of events) {
    if (e.contract !== "sarrafRegistry") continue;
    if (lc(e.args.sarraf) !== s) continue;
    if (e.event === "Certified") certified = true;
    else if (e.event === "Decertified") certified = false;
    else if (e.event === "BusinessApproved") endsAt = 0;
    else if (e.event === "BusinessApprovalWithdrawn") endsAt = Number(e.args.from);
  }
  return certified && (endsAt === 0 || chainNow(events, now) < endsAt);
}

// ------------------------------------------------------------- network stats

/** The later of wall-clock and the latest block time: on a time-warped dev
 *  chain block time runs ahead; on a real chain the two coincide. */
export function chainNow(events: IndexedEvent[], now: number): number {
  return events.length ? Math.max(now, events[events.length - 1].blockTime) : now;
}

export interface NetworkStats {
  /** All hawala in existence == all USDT in the pool. */
  totalSupply: string;
  totalFees: string;
  claimsPaid: string;
  sarrafCount: number;
  memberCount: number;
  certificationFloor: string;
}

/** Discover every sarraf that has ever emitted a Deposited event. */
export function knownSarrafs(events: IndexedEvent[]): string[] {
  const set = new Set<string>();
  for (const e of events) {
    if (e.contract === "reservePool" && e.event === "Deposited") set.add(lc(e.args.sarraf));
  }
  return [...set];
}

export function networkStats(events: IndexedEvent[], now: number): NetworkStats {
  let totalFees = 0n;
  let claimsPaid = 0n;
  for (const e of events) {
    if (e.contract === "reservePool" && e.event === "Redeemed") {
      totalFees += BigInt(e.args.fee);
    } else if (e.contract === "insuranceFund" && e.event === "ClaimPaid") {
      claimsPaid += BigInt(e.args.amount);
    }
  }
  const members = new Set(allMembers(events));
  return {
    totalSupply: totalDeposits(events).toString(),
    totalFees: totalFees.toString(),
    claimsPaid: claimsPaid.toString(),
    sarrafCount: knownSarrafs(events).length,
    memberCount: members.size,
    certificationFloor: certificationFloors(events, chainNow(events, now)).entry.toString(),
  };
}

/** All currently-homed member addresses across every sarraf. */
export function allMembers(events: IndexedEvent[]): string[] {
  const home = new Map<string, string | undefined>();
  for (const e of events) {
    if (e.contract !== "memberRegistry") continue;
    if (e.event === "MemberAdded") home.set(lc(e.args.member), lc(e.args.sarraf));
    else if (e.event === "MemberRehomed") home.set(lc(e.args.member), lc(e.args.toSarraf));
    else if (e.event === "MemberRemoved" || e.event === "MemberLeft") home.set(lc(e.args.member), undefined);
  }
  return [...home.entries()].filter(([, h]) => h !== undefined).map(([m]) => m);
}
