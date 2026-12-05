/**
 * Client for the @dovizir/indexer REST API (the Sarraf desk's data source).
 * Base URL from NEXT_PUBLIC_INDEXER_URL, default http://127.0.0.1:4000.
 */
export const INDEXER_URL =
  process.env.NEXT_PUBLIC_INDEXER_URL?.replace(/\/$/, "") ?? "http://127.0.0.1:4000";

export type CertBand = "certified" | "at-risk" | "below-floor";

export interface SarrafPnl {
  sarraf: string;
  depositVolume: string;
  issuedVolume: string;
  redemptionVolume: string;
  feesGenerated: string;
  feeSplit: { maintenance: string; overseeing: string };
  spreadBps: number;
  redemptionCount: number;
}

export interface SarrafView {
  sarraf: string;
  trancheId: string;
  backing: string;
  outstanding: string;
  coverageBps: number;
  coverageRatio: number;
  creditRateBps: number;
  creditRateAdvisory: true;
  certifiedOnChain: boolean;
  twab: string;
  certificationFloor: string;
  exitFloor: string;
  certBand: CertBand;
  memberCount: number;
  members: string[];
  pnl: SarrafPnl;
  lastEventBlock: number;
}

export interface NetworkStats {
  totalBacking: string;
  totalOutstanding: string;
  totalFees: string;
  claimsPaid: string;
  sarrafCount: number;
  memberCount: number;
  certificationFloor: string;
  coverageBps: number;
}

export interface IndexerHealth {
  ok: boolean;
  chainId: number;
  configured: boolean;
  lastSyncedBlock: string;
  events: number;
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, { signal });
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
  sarraf: (addr: string, signal?: AbortSignal) =>
    get<SarrafView>(`/sarraf/${addr}`, signal),
  member: (addr: string, signal?: AbortSignal) => get(`/member/${addr}`, signal),
  insurance: (addr: string, signal?: AbortSignal) =>
    get<SarrafInsuranceView>(`/sarraf/${addr}/insurance`, signal),
};
