/**
 * Operations dashboard: the GET /admin/ops payload (services/indexer/src/ops.ts),
 * its client, and the pure ok / warn / critical rules (thresholds.ts).
 */
import { INDEXER_URL } from "../indexer";
import { clearRampSession, rampSessionHeaders } from "../ramp-session";
import { OPS_THRESHOLDS as T } from "./thresholds";

export type Level = "ok" | "warn" | "critical" | "unknown";

export interface GasWindow { ops: number; failed: number; gas: string }
export interface OpsRecovery {
  account: string;
  handle: string | null;
  sarraf: string;
  sarrafName: string | null;
  startedAt: number;
  executesAt: number;
  secondsLeft: number;
  status: "pending" | "executable" | "executing";
  txHash: string;
  push: boolean | null;
}
export interface OpsPayout { id: string; to: string; amount: string; reason: string; proposedAt: number; readyAt: number; secondsLeft: number; txHash: string }
export interface OpsSarraf {
  sarraf: string;
  name: string | null;
  certified: boolean;
  backing: string;
  outstanding: string;
  cap: string;
  utilisationBps: number;
  twab: string;
  band: "certified" | "at-risk" | "below-floor";
}
export interface OpsPayload {
  generatedAt: number;
  chainId: number;
  pushTracked: boolean;
  recoveries: OpsRecovery[];
  paymaster: {
    address: string;
    deposit: string | null;
    staked: boolean | null;
    stake: string | null;
    unstakeDelaySec: number | null;
    withdrawTime: number | null;
    error: string | null;
    d1: GasWindow;
    d7: GasWindow;
    perSarraf: { sarraf: string; name: string | null; d1: GasWindow; d7: GasWindow }[];
    burnPerDay: string;
    daysLeft: number | null;
  };
  wallets: { role: "executor" | "utility"; address: string; balance: string | null; error: string | null }[];
  treasury: {
    address: string;
    pending: OpsPayout[];
    pendingTotal: string;
    fund: { total: string; overseeing: string; maintenance: string } | null;
    fundError: string | null;
  };
  /** Absent on an indexer older than the issuance fee. */
  issuance?: {
    collected: string;
    state: {
      totalIssued: string;
      activatedAt: number;
      deployedAt: number;
      rateBps: number;
      treasuryBalance: string;
      sarrafs: { sarraf: string; name: string | null; issuedBeforeFee: string; earlyAdopter: boolean; exempt: boolean }[];
    } | null;
    error: string | null;
  };
  protocol: {
    tvl: string;
    outstanding: string;
    floor: string;
    exitFloor: string;
    certifiedCount: number;
    defaultSarrafCap: string;
    pause: { paused: boolean; pausedUntil: number; cooldownEndsAt: number; canPause: boolean };
    sarrafs: OpsSarraf[];
    nearFloor: string[];
  };
  indexer: { lastSyncedBlock: string; head: string | null; lag: number | null; error: string | null };
}

export class OpsError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** GET /admin/ops with the read-session bearer token (useRampSession().ensure() first). */
export async function fetchOps(signal?: AbortSignal): Promise<OpsPayload> {
  const session = rampSessionHeaders();
  const res = await fetch(`${INDEXER_URL}/admin/ops`, { headers: session, signal });
  if (res.status === 401 && session.authorization) clearRampSession();
  if (!res.ok) throw new OpsError(`ops ${res.status}`, res.status);
  return (await res.json()) as OpsPayload;
}

// ------------------------------------------------------------------ rules

const worst = (...ls: Level[]): Level =>
  ls.includes("critical") ? "critical" : ls.includes("warn") ? "warn" : ls.includes("unknown") ? "unknown" : "ok";
export { worst };

/** 18-decimal wei string → coin units (display precision only). */
export const coin = (wei: string | null): number | null => (wei === null ? null : Number(BigInt(wei) / 10n ** 12n) / 1e6);

export function recoveryLevel(r: OpsRecovery): Level {
  if (r.status !== "pending") return "critical"; // the veto window is over
  return r.secondsLeft < T.recovery.criticalHoursLeft * 3600 ? "critical" : "warn";
}
export const recoveriesLevel = (rs: OpsRecovery[]): Level => (rs.length ? worst(...rs.map(recoveryLevel)) : "ok");

export function paymasterLevel(p: OpsPayload["paymaster"]): Level {
  if (p.deposit === null) return "unknown";
  if (p.daysLeft === null) return BigInt(p.deposit) === 0n ? "critical" : "ok"; // nothing burning
  if (p.daysLeft < T.paymaster.criticalDays) return "critical";
  return p.daysLeft < T.paymaster.warnDays ? "warn" : "ok";
}

export function walletLevel(w: OpsPayload["wallets"][number]): Level {
  const v = coin(w.balance);
  if (v === null) return "unknown";
  const lim = T.wallets[w.role];
  return v < lim.critical ? "critical" : v < lim.warn ? "warn" : "ok";
}
/** Unconfigured wallets (zero address) are "unknown", not alarming. */
export const walletsLevel = (ws: OpsPayload["wallets"]): Level => worst(...ws.map(walletLevel));

export function payoutLevel(p: OpsPayout): Level {
  return p.secondsLeft < T.payouts.criticalHoursLeft * 3600 ? "critical" : "warn";
}
export const payoutsLevel = (ps: OpsPayout[]): Level => (ps.length ? worst(...ps.map(payoutLevel)) : "ok");

export function utilisationLevel(bps: number): Level {
  return bps >= T.protocol.criticalUtilisationBps ? "critical" : bps >= T.protocol.warnUtilisationBps ? "warn" : "ok";
}
export function protocolLevel(p: OpsPayload["protocol"]): Level {
  if (p.pause.paused) return "critical";
  return worst(
    p.nearFloor.length ? "warn" : "ok",
    ...p.sarrafs.map((s) => utilisationLevel(s.utilisationBps)),
  );
}

export function indexerLevel(i: OpsPayload["indexer"]): Level {
  if (i.lag === null) return "unknown";
  return i.lag > T.indexer.criticalLag ? "critical" : i.lag > T.indexer.warnLag ? "warn" : "ok";
}

/** Seconds → [days, hours, minutes] for the duration strings. */
export function splitDuration(s: number): { d: number; h: number; m: number } {
  const t = Math.max(0, Math.floor(s));
  return { d: Math.floor(t / 86_400), h: Math.floor((t % 86_400) / 3600), m: Math.floor((t % 3600) / 60) };
}

/** Block explorer for the configured chain (celoscan on Celo). */
export function explorerBase(chainId: number): string | null {
  if (chainId === 42220) return "https://celoscan.io";
  if (chainId === 11142220) return "https://sepolia.celoscan.io";
  return null;
}
