/**
 * Client for the indexer's /toman routes (toman through representatives).
 * Every call carries the read session; money-bearing changes add an EIP-712
 * signature built by the SDK over exactly what is sent. Toman figures are
 * whole toman strings (format them with tomanToStored + FiatAmount), USDT
 * amounts are base units (6 dp).
 */
import { useQuery } from "@tanstack/react-query";
import { useAccount, useSignTypedData } from "wagmi";
import type { Hex } from "viem";
import {
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  getChainId,
  getProtocolGuard,
  tomanRepPayload,
  type TomanPayWay,
  type TomanReceiveWay,
  type TomanRepKind,
} from "@dovizir/sdk";
import { INDEXER_URL } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { clearRampSession, rampSessionFor, rampSessionHeaders } from "@/lib/ramp-session";

export type SaleMethod = "card" | "pol";
export type SaleState = "asking" | "accepted" | "funded" | "sent" | "done" | "declined" | "expired" | "returned" | "disputed";
export type PartState = "waiting" | "sent" | "confirmed" | "disputed" | "undecided" | "closed";
export const OPEN_SALE: SaleState[] = ["asking", "accepted", "funded", "sent", "disputed"];

export interface Label {
  name: string | null;
  handle: string | null;
}

export interface SaleView {
  id: string;
  role: "customer" | "representative" | "sarraf";
  state: SaleState;
  method: SaleMethod;
  usdt: string;
  toman: string;
  rate: string;
  fromOwnToman: string;
  toSarrafUsdt: string;
  toRepUsdt: string;
  createdAt: number;
  answerBy: number | null;
  fundBy: number | null;
  payBy: number | null;
  sentAt: number | null;
  doneAt: number | null;
  sarraf: Label;
  representative: { handle: string | null; kind: TomanRepKind };
  customer?: {
    handle: string | null;
    checkedName: { name: string; by: Label; method: string; checkedAt: number } | null;
  };
  receipt: { codeLabel: string; code: string; hasImage: boolean } | null;
  fund?: { escrow: Hex; data: Hex; usdt: string };
  escrow: { dealId: string; parts: { id: number; usdt: string; toRep: boolean; state: PartState }[] } | null;
}

export interface SaleTerms {
  sarraf: Label;
  ownSarraf: boolean;
  representative: { handle: string | null; kind: TomanRepKind; open: boolean } | null;
  rate: string | null;
  methods: SaleMethod[];
  methodLimitToman: string;
  maxUsdt: string;
  name: { checked: boolean; void: boolean };
}

export interface Figures {
  held: string;
  onItsWay: string;
  readyToPay: string;
  reserved: string;
  handingOver: string;
  notInPayingAccounts: string;
  sendableToday: string;
  receiveRoom: string;
  stopReceiving: string | null;
  commissionEarned: string;
  bankFeesRepaid: string;
  unsigned: number;
  accounts: { id: string; balance: string; onItsWay: string; canSendToday: string; sentToday: string; sentThisMonth: string }[];
  settle: unknown;
}

export interface RepAccount {
  id: string;
  bank: string;
  kind: "personal" | "business";
  receives: boolean;
  pays: boolean;
  hasCard: boolean;
  nickname: string;
}

export interface RepTermsView {
  kind: TomanRepKind;
  ceiling: string;
  workingAmount: string;
  pays: TomanPayWay[];
  receives: TomanReceiveWay[];
  commissionBps: number;
  paused: boolean;
  open: boolean;
  ownOffer: string;
}

export interface MyRep {
  representative: RepTermsView & { sarraf: Label };
  accounts: RepAccount[];
  figures: Figures | { tampered: true } | null;
}

export interface SarrafRep extends RepTermsView {
  representative: Hex;
  handle: string | null;
  accounts: RepAccount[];
  figures: Figures | { tampered: true } | null;
}

export interface LedgerEntry {
  seq: number;
  hash: Hex;
  kind: string;
  amount: string;
  account: string;
  method: string;
  ref: string;
  createdAt: number;
  proposedBy: "representative" | "sarraf" | "other";
  signedBy: { representative: boolean; sarraf: boolean };
}

export interface NameView {
  checked: boolean;
  void: boolean;
  by: Label | null;
  method: string | null;
  checkedAt: number | null;
  name?: string | null;
}

/** A refusal from the toman routes: HTTP status, the server's code, and the body. */
export class TomanError extends Error {
  constructor(
    public status: number,
    public code: string | undefined,
    public body: Record<string, unknown>,
  ) {
    super(`toman ${status}${code ? ` ${code}` : ""}`);
  }
}

export async function tomanCall<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...rampSessionHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) clearRampSession();
  if (!res.ok) {
    const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new TomanError(res.status, typeof b.code === "string" ? b.code : undefined, b);
  }
  return (await res.json()) as T;
}

/** An authenticated image (the receipt) as an object URL. */
export async function tomanImage(path: string): Promise<string> {
  const res = await fetch(`${INDEXER_URL}${path}`, { headers: rampSessionHeaders() });
  if (!res.ok) throw new TomanError(res.status, undefined, {});
  return URL.createObjectURL(await res.blob());
}

/** A query behind the read session (the first one asks for one signature). */
function useSessionQuery<T>(key: unknown[], path: string | null, opts: { refetchInterval?: number | false; retry?: boolean } = {}) {
  const { address } = useAccount();
  const session = useRampSession();
  return useQuery({
    queryKey: ["toman", address, ...key],
    enabled: !!address && !!path,
    retry: opts.retry ?? false,
    refetchInterval: opts.refetchInterval,
    queryFn: () => session.wrap(() => tomanCall<T>(path!)),
  });
}

export const useSales = (refetchInterval: number | false = 4_000) =>
  useSessionQuery<{ sales: SaleView[] }>(["sales"], "/toman/sales", { refetchInterval });

export const useSale = (id: string | null) =>
  useSessionQuery<SaleView>(["sale", id], id ? `/toman/sales/${encodeURIComponent(id)}` : null, { refetchInterval: 3_000 });

export function useSaleTerms(code: string | null, method: SaleMethod) {
  const q = new URLSearchParams({ method, ...(code ? { rep: code } : {}) });
  return useSessionQuery<SaleTerms>(["terms", code, method], `/toman/sale/terms?${q}`);
}

export const useMyName = () => useSessionQuery<NameView>(["name-me"], "/toman/names/me");
export const useMyRep = () => useSessionQuery<MyRep>(["rep"], "/toman/rep", { refetchInterval: 5_000 });
export const useRepCode = (on: boolean) => useSessionQuery<{ code: string }>(["rep-code"], on ? "/toman/rep/code" : null);
export const useLedger = (rep: string | undefined) =>
  useSessionQuery<{ verified: boolean; entries: LedgerEntry[]; figures: Figures | null }>(
    ["ledger", rep],
    rep ? `/toman/reps/${rep}/ledger` : null,
    { refetchInterval: 5_000 },
  );
export const useSarrafReps = () => useSessionQuery<{ representatives: SarrafRep[] }>(["reps"], "/toman/reps", { refetchInterval: 6_000 });
export const useNameOf = (member: string | undefined) =>
  useSessionQuery<NameView & { member: string }>(["name-of", member], member ? `/toman/names/${member}` : null);

/** GET /toman/rep only when a read session already exists (the home never starts one by itself). */
export function useRepIfSignedIn() {
  const { address } = useAccount();
  return useQuery({
    queryKey: ["toman", address, "rep-quiet"],
    enabled: !!address && !!rampSessionFor(address),
    retry: false,
    staleTime: 60_000,
    queryFn: () => tomanCall<MyRep>("/toman/rep"),
  });
}

/** Signed changes: the sarraf's appointment, name check and either side's ledger signature. */
export function useTomanSigner() {
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const session = useRampSession();
  const now = () => Math.floor(Date.now() / 1000);

  async function appoint(rep: Hex, t: Omit<RepTermsView, "open" | "ownOffer">) {
    const issuedAt = now();
    const terms = { kind: t.kind, ceiling: t.ceiling, workingAmount: t.workingAmount, pays: t.pays, receives: t.receives, commissionBps: t.commissionBps, paused: t.paused };
    const typed = buildTomanActionTypedData(
      { party: address!, subject: rep.toLowerCase(), action: "appoint", payload: tomanRepPayload(terms), issuedAt: BigInt(issuedAt) },
      getChainId(),
      getProtocolGuard(),
    );
    const signature = await signTypedDataAsync(typed as never);
    await session.ensure();
    return tomanCall("/toman/reps", { appoint: { sarraf: address, representative: rep, ...terms, issuedAt }, signature });
  }

  async function checkName(member: Hex, name: string) {
    const issuedAt = now();
    const check = { sarraf: address!, member, name, method: "in-person" as const, issuedAt: BigInt(issuedAt) };
    const signature = await signTypedDataAsync(buildNameCheckTypedData(check, getChainId(), getProtocolGuard()) as never);
    await session.ensure();
    return tomanCall("/toman/names", { check: { ...check, issuedAt }, signature });
  }

  async function signEntries(rep: Hex, hashes: Hex[]) {
    const issuedAt = now();
    const typed = buildTomanLedgerSignTypedData({ party: address!, representative: rep, entries: hashes, issuedAt: BigInt(issuedAt) }, getChainId(), getProtocolGuard());
    const signature = await signTypedDataAsync(typed as never);
    await session.ensure();
    return tomanCall(`/toman/reps/${rep}/ledger/sign`, { hashes, issuedAt, signature });
  }

  return { appoint, checkName, signEntries };
}

/** The QR a representative prints, and what a customer's scan or paste gives back. */
export const sellLink = (code: string) => `${window.location.origin}/sell-toman?rep=${encodeURIComponent(code)}`;

export function repCodeFrom(text: string): string | null {
  const t = text.trim();
  try {
    const u = new URL(t);
    const c = u.searchParams.get("rep");
    return c && /^[A-Za-z0-9_-]{6,80}$/.test(c) ? c : null;
  } catch {
    return /^[A-Za-z0-9_-]{6,80}$/.test(t) ? t : null;
  }
}

/** USDT base units × toman per USDT → whole toman, rounded down (the server's figure is the one that counts). */
export function tomanFor(usdt: bigint, rate: string | null): bigint {
  if (!rate || !/^\d+$/.test(rate)) return 0n;
  return (usdt * BigInt(rate)) / 1_000_000n;
}
