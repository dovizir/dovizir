/**
 * Client for the @dovizir/indexer REST API (the Sarraf desk's data source).
 * Base URL from NEXT_PUBLIC_INDEXER_URL, default http://127.0.0.1:4000.
 */
import { clearRampSession, rampSessionHeaders } from "./ramp-session";
export const INDEXER_URL =
  process.env.NEXT_PUBLIC_INDEXER_URL?.replace(/\/$/, "") ?? "http://127.0.0.1:4000";

export type CertBand = "certified" | "at-risk" | "below-floor";

export interface SarrafPnl {
  sarraf: string;
  depositVolume: string;
  sentVolume: string;
  returnedVolume: string;
  redemptionVolume: string;
  feesGenerated: string;
  spreadBps: number;
  redemptionCount: number;
}

/** The business check in force; a withdrawal ends it at `endsAt` (unix seconds). */
export interface BusinessApproval {
  approvedAt: number;
  endsAt?: number;
  reason?: string;
}

export interface SarrafView {
  sarraf: string;
  trancheId: string;
  supply: string;
  held: string;
  withCustomers: string;
  certifiedOnChain: boolean;
  twab: string;
  certificationFloor: string;
  exitFloor: string;
  live: boolean;
  /** A suspension announced or in force; `from` in unix seconds. */
  suspension?: { from: number; reason: string };
  /** False: the sarraf is new. */
  everCertified?: boolean;
  business?: BusinessApproval;
  pendingFloor?: { floor: string; newcomersAt: number; certifiedAt: number };
  certBand: CertBand;
  memberCount: number;
  /** Only for the desk itself (read session) and the maintainer. */
  members?: string[];
  pnl: SarrafPnl;
  lastEventBlock: number;
}

export interface NetworkStats {
  totalSupply: string;
  totalFees: string;
  claimsPaid: string;
  sarrafCount: number;
  memberCount: number;
  certificationFloor: string;
}

export interface IndexerHealth {
  ok: boolean;
  chainId: number;
  configured: boolean;
  lastSyncedBlock: string;
  events: number;
}

/**
 * A per-person history read (/member/:addr, /member/:addr/activity,
 * /sarraf/:addr/activity): the indexer serves them only to a read session of
 * the account itself, its home sarraf, or the maintainer. Call it inside
 * useRampSession().wrap(...) so a session exists; a 401 drops the token.
 */
export async function privateGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, { signal, headers: rampSessionHeaders() });
  if (res.status === 401) clearRampSession();
  if (!res.ok) throw new Error(`indexer ${path}: ${res.status}`);
  return (await res.json()) as T;
}

async function get<T>(path: string, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, { signal, headers });
  if (!res.ok) throw new Error(`indexer ${path}: ${res.status}`);
  return (await res.json()) as T;
}

/** Wire shape of /sarraf/:addr/insurance — bigints arrive as strings. */
export type SarrafInsuranceView = {
  bondsUnderManagement: string;
  shopCount: number;
  unearned: string;
  earned: string;
  outstandingExposure: string;
  withdrawable: string;
  strikes: number;
};

/** Public branding — served by the indexer only while the sarraf is certified. */
export interface SarrafProfile {
  name: string;
  logo?: string;
}

/** Queue a signed join request with the sarraf's desk. */
export async function joinRequest(body: {
  request: { account: string; sarraf: string; name: string; issuedAt: string };
  signature: string;
  /** JoinSarraf, for a sarraf that is not certified (MemberRegistry checks it). */
  consent?: { deadline: string; signature: string };
}) {
  const res = await fetch(`${INDEXER_URL}/members/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`join: ${res.status}`);
  return (await res.json()) as { ok: true };
}

export const indexer = {
  health: (signal?: AbortSignal) => get<IndexerHealth>("/health", signal),
  sarrafProfile: (addr: string, signal?: AbortSignal) =>
    get<{ profile: SarrafProfile | null }>(`/sarraf/${addr}/profile`, signal),
  stats: (signal?: AbortSignal) => get<NetworkStats>("/stats", signal),
  /** Public figures; `members` comes too when the desk's read session is live. */
  sarraf: (addr: string, signal?: AbortSignal) =>
    get<SarrafView>(`/sarraf/${addr}`, signal, rampSessionHeaders()),
  /** Read session required (privateGet): wrap the call in useRampSession().wrap. */
  member: (addr: string, signal?: AbortSignal) => privateGet(`/member/${addr}`, signal),
  insurance: (addr: string, signal?: AbortSignal) =>
    get<SarrafInsuranceView>(`/sarraf/${addr}/insurance`, signal),
  /** Certified desks (move targets; isLive and isAccepting are read live). */
  certifiedSarrafs: (signal?: AbortSignal) =>
    get<{ sarrafs: { address: string; name: string | null }[] }>("/sarrafs/certified", signal),
};

// ------------------------------------------------------------ admin (G3)

/** One row of GET /admin/sarrafs (bigints as strings). */
export interface AdminSarrafRow {
  sarraf: string;
  certifiedOnChain: boolean;
  supply: string;
  memberCount: number;
  feesGenerated: string;
  business?: BusinessApproval;
  profile: { name: string; logo?: string; listed: boolean; issuedAt: number } | null;
}

/** Profile logos may be indexer-relative (/sarraf-logos/…); make them absolute. */
export function logoUrl(logo?: string): string | undefined {
  if (!logo) return undefined;
  if (logo.startsWith("/sarraf-logos/")) return `${INDEXER_URL}${logo}`;
  return logo.startsWith("https://") ? logo : undefined;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not json */
    }
    throw new Error(`indexer ${path}: ${msg}`);
  }
  return (await res.json()) as T;
}

/** Maintainer-signed profile write (sign with buildSarrafProfileUpdateTypedData). */
export function saveSarrafProfile(body: {
  update: { sarraf: string; name: string; logo: string; listed: boolean; issuedAt: number };
  signature: string;
  logoUpload?: { mime: string; dataBase64: string };
}) {
  return post<{ ok: true }>("/admin/sarraf-profile", body);
}

/** Desk-signed shop mark (sign with buildShopMarkTypedData; see lib/ramp-auth.ts useShopMark). */
export function setShopMark(body: {
  mark: { sarraf: string; member: string; shop: boolean; issuedAt: number };
  signature: string;
}) {
  return post<{ ok: true }>("/members/shop", body);
}

export const indexerAdmin = {
  /** All of them with the maintainer's read session (`all`), else the certified ones. `small`: those only counted (admin-routes.ts). */
  sarrafs: (signal?: AbortSignal) =>
    get<{ all: boolean; sarrafs: AdminSarrafRow[]; small?: number }>("/admin/sarrafs", signal, rampSessionHeaders()),
  /** Read session required: the member, its sarraf or the maintainer. */
  shopMark: (member: string, signal?: AbortSignal) =>
    privateGet<{ member: string; shop: boolean; sarraf: string | null }>(`/members/${member}/shop`, signal),
};
