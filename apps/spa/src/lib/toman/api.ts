/**
 * Client for the indexer's /toman routes (toman through representatives).
 * Every call carries the read session; money-bearing changes add an EIP-712
 * signature built by the SDK over exactly what is sent. Toman figures are
 * whole toman strings (format them with tomanToStored + FiatAmount), USDT
 * amounts are base units (6 dp).
 */
import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient, useSignTypedData, useWriteContract } from "wagmi";
import { zeroHash, type Hex } from "viem";
import {
  buildNameCheckTypedData,
  buildTomanActionTypedData,
  buildTomanLedgerSignTypedData,
  buildTomanNotReceivedTypedData,
  buildTomanSplitTypedData,
  getChainId,
  getProtocolGuard,
  tomanEscrowAbi,
  tomanRepPayload,
  TOMAN_POS_RISKS_VERSION,
  type TomanPayWay,
  type TomanReceiveWay,
  type TomanRepKind,
} from "@dovizir/sdk";
import { INDEXER_URL } from "@/lib/indexer";
import { isCancelled } from "@/lib/toman/cancelled";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";
import { useRampSession } from "@/lib/ramp-auth";
import { clearRampSession, onRampSession, rampSessionFor, rampSessionHeaders } from "@/lib/ramp-session";

export type SaleMethod = "card" | "pol";
export type SaleState = "asking" | "accepted" | "funded" | "sent" | "done" | "declined" | "expired" | "returned" | "disputed";
export type PartState = "waiting" | "sent" | "confirmed" | "disputed" | "undecided" | "closed";
export const OPEN_SALE: SaleState[] = ["asking", "accepted", "funded", "sent", "disputed"];

/** What the receiver's silence does to a part marked sent, and exactly when (unix seconds, the server's clock). */
export interface Silence {
  releaseAt: number;
  onSilence: "release" | "dispute";
  /** The protocol is paused: the time stands still, so it can still move. */
  paused: boolean;
  /** The time has passed and it counts as received, but the deal's other parts keep the hawala in escrow: "Not received" still stops it. */
  counted?: boolean;
}
/** How long somebody usually takes to answer: within 5 or 15 minutes, an hour, a day, or longer. */
export type AnswerSpeed = "5m" | "15m" | "1h" | "1d" | "3d";

export interface Label {
  name: string | null;
  handle: string | null;
}

export interface SaleView {
  id: string;
  /** It ran out of time, and the server is still looking whether its hawala went into the escrow. */
  searching?: boolean;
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
  escrow: { dealId: string; parts: { id: number; usdt: string; toRep: boolean; state: PartState; counted?: boolean }[] } | null;
  /** While a part waits for the customer's answer. */
  silence?: Silence | null;
}

/** May I make a toman deal: is my name checked, and is my own sarraf certified now? */
export interface NameTerms {
  checked: boolean;
  void: boolean;
  sarrafNotCertified: boolean;
}

export interface SaleTerms {
  sarraf: Label;
  ownSarraf: boolean;
  representative: { handle: string | null; kind: TomanRepKind; open: boolean } | null;
  rate: string | null;
  methods: SaleMethod[];
  methodLimitToman: string;
  maxUsdt: string;
  name: NameTerms;
}

// ------------------------------------------------------------------ flow 2: buying at a representative

export type PurchaseWay = "pos" | "transfer" | "cash";
export type TransferBy = "card" | "pol";
export type PurchaseState = "requested" | "held" | "sent" | "done" | "declined" | "cancelled" | "expired" | "returned" | "disputed";
export const OPEN_PURCHASE: PurchaseState[] = ["requested", "held", "sent", "disputed"];

export interface PurchaseReceipt {
  by: "customer" | "representative";
  hasImage: boolean;
  codeLabel: string | null;
  code: string | null;
}

export interface PurchaseView {
  id: string;
  role: "customer" | "representative" | "sarraf";
  state: PurchaseState;
  way: PurchaseWay;
  transferBy: TransferBy | null;
  usdt: string;
  toman: string;
  rate: string;
  createdAt: number;
  answerBy: number | null;
  payBy: number | null;
  paidAt: number | null;
  doneAt: number | null;
  sarraf: Label | null;
  representative: { handle: string | null; kind: TomanRepKind } | null;
  account: { bank: string; kind: "personal" | "business" } | null;
  receipts: PurchaseReceipt[];
  sentBack: { at: number; hasImage?: boolean; codeLabel: string | null; code: string | null } | null;
  escrow: { dealId: string; part: PartState } | null;
  /** While it waits for the representative's answer. */
  silence?: Silence | null;
  /** Customer only: how fast this representative usually answers. */
  usuallyAnswers?: AnswerSpeed | null;
  /** Customer only: the code a representative scans, while no representative has it. */
  pickup?: string;
  customer?: {
    handle: string | null;
    checkedName: { name: string; by: Label; method: string; checkedAt: number } | null;
  };
  /** Representative only, while requested: the openFromFloat call that holds the hawala. */
  hold?: { escrow: Hex; data: Hex };
  /** Held on chain by the representative without a request: the server recorded it (no name or limits were checked). */
  unrequested?: boolean;
}

export interface PurchaseTerms {
  sarraf: Label;
  ownSarraf: boolean;
  representative: { handle: string | null; kind: TomanRepKind; open: boolean } | null;
  rate: string | null;
  ways: PurchaseWay[];
  maxUsdt: string;
  floatUsdt: string | null;
  perDealUsdt: string;
  left7dUsdt: string;
  posDayToman: string;
  name: NameTerms;
}

export interface HandoverView {
  id: string;
  role: "sender" | "receiver" | "sarraf";
  state: "sent" | "confirmed" | "not-arrived";
  amount: string;
  method: TomanPayWay;
  createdAt: number;
  answeredAt: number | null;
  from: { handle: string | null; kind: TomanRepKind; bank: string | null };
  to: { kind: "representative"; handle: string | null } | { kind: "sarraf"; sarraf: Label };
  receipt: { codeLabel: string; code: string; hasImage: boolean };
  /** The sarraf's desk only. */
  fromAddress?: Hex;
}

export interface HawalaQuote {
  /** The quote the transfer is claimed against (its rate holds for 15 minutes). */
  quote: string;
  validUntil: number;
  amount: string;
  usdt: string;
  rate: string;
  buyRate: string;
  sellRate: string;
  sarraf: Label;
  /** abi-encoded recipient, for the app's own transfer (never shown). */
  payTo: Hex;
}

export interface SettleView {
  amount: string;
  due: number;
  progress: string;
  confirmed: string;
  state: "open" | "done" | "overdue";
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
  settle: SettleView | null;
}

export interface RepAccount {
  id: string;
  bank: string;
  kind: "personal" | "business";
  receives: boolean;
  pays: boolean;
  hasCard: boolean;
  /** A number customers of a large purchase can pay into is kept (encrypted). */
  hasNumber?: boolean;
  hasSheba?: boolean;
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
  posAccepted?: boolean;
  posUsable?: boolean;
  settle?: { amount: string; at: number; due: number } | null;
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
  /** Bought with hawala: the transfer was read on chain, so it counts on the representative's signature. */
  onChain?: boolean;
  /** Already stated by acting (a purchase confirmed on chain, toman another representative sent and this one confirmed): counts unsigned. */
  fact?: boolean;
  /** Nobody confirmed this toman: three days without an answer counted as receipt. */
  unconfirmed?: boolean;
}

export interface NameView extends NameTerms {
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

export const usePurchases = (refetchInterval: number | false = 4_000) =>
  useSessionQuery<{ purchases: PurchaseView[] }>(["purchases"], "/toman/purchases", { refetchInterval });

export const usePurchase = (id: string | null) =>
  useSessionQuery<PurchaseView>(["purchase", id], id ? `/toman/purchases/${encodeURIComponent(id)}` : null, { refetchInterval: 3_000 });

export function usePurchaseTerms(code: string | null, way: PurchaseWay, by: TransferBy) {
  const q = new URLSearchParams({ way, ...(way === "transfer" ? { by } : {}), ...(code ? { rep: code } : {}) });
  return useSessionQuery<PurchaseTerms>(["pterms", code, way, by], `/toman/purchase/terms?${q}`);
}

export const useHandovers = (on = true) =>
  useSessionQuery<{ handovers: HandoverView[] }>(["handovers"], on ? "/toman/handovers" : null, { refetchInterval: 6_000 });
export const usePeers = (on: boolean) => useSessionQuery<{ peers: { code: string; handle: string | null; kind: TomanRepKind }[] }>(["peers"], on ? "/toman/rep/peers" : null);
export const useFloat = (rep: string | undefined) =>
  useSessionQuery<{ usdt: string; promised: string; tranches?: { trancheId: string; usdt: string; promised: string }[] }>(
    ["float", rep],
    rep ? `/toman/reps/${rep}/float` : null,
    { refetchInterval: 8_000 },
  );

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

  /** The representative accepts the two کارتخوان risks (signed). */
  async function acceptPos() {
    const issuedAt = now();
    const typed = buildTomanActionTypedData(
      { party: address!, subject: address!.toLowerCase(), action: "accept-pos", payload: TOMAN_POS_RISKS_VERSION, issuedAt: BigInt(issuedAt) },
      getChainId(),
      getProtocolGuard(),
    );
    const signature = await signTypedDataAsync(typed as never);
    await session.ensure();
    return tomanCall("/toman/rep/accept-pos", { issuedAt, signature });
  }

  return { appoint, checkName, signEntries, acceptPos };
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

/** The link a shop's QR opens for a customer buying hawala, and the customer's own code a representative scans. */
export const buyLink = (code: string) => `${window.location.origin}/buy-toman?rep=${encodeURIComponent(code)}`;
export const pickupLink = (code: string) => `${window.location.origin}/buy-toman?buy=${encodeURIComponent(code)}`;

/** USDT base units to pay `usdt` at `rate` toman per USDT, rounded up (what the customer pays). */
export function tomanToPayFor(usdt: bigint, rate: string | null): bigint {
  if (!rate || !/^\d+$/.test(rate)) return 0n;
  return (usdt * BigInt(rate) + 999_999n) / 1_000_000n;
}

// ------------------------------------------------------------------ flows 3 and 4: large orders

export type OrderDirection = "sell" | "buy";
export type OrderState = "asking" | "quoted" | "funded" | "done" | "returned" | "cancelled" | "expired" | "declined";
export const OPEN_ORDER: OrderState[] = ["asking", "quoted", "funded"];
export type OrderMethod = "card" | "pol" | "paya" | "satna";

export interface OrderPartView {
  idx: number;
  toman: string;
  rial: string;
  usdt: string;
  method: OrderMethod;
  payOn: number;
  arrivesAt: number;
  state: PartState;
  outcome: "paid" | "returned" | "divided" | null;
  sentAt: number | null;
  representative: { handle: string | null; kind: TomanRepKind; isSarraf: boolean };
  account: { bank: string; kind: "personal" | "business" } | null;
  receipt: { codeLabel: string; code: string; hasImage: boolean } | null;
  silence?: Silence | null;
  /** The customer's view, when the customer pays. */
  usuallyAnswers?: AnswerSpeed | null;
  /** The representative's and the sarraf's views. */
  offer?: "offered" | "accepted" | "declined" | "none";
  answerBy?: number | null;
  from?: { holder: string; ends: string };
  /** The sarraf's view only. */
  representativeAddress?: Hex;
  declined?: number;
}

export interface OrderView {
  id: string;
  /** It ran out of time, and the server is still looking whether its hawala went into the escrow. */
  searching?: boolean;
  role: "customer" | "sarraf" | "representative";
  direction: OrderDirection;
  state: OrderState;
  usdt: string;
  rate: string | null;
  toman: string | null;
  finishBy: number | null;
  quoteUntil: number | null;
  askUntil: number | null;
  payBy: number | null;
  createdAt: number;
  doneAt: number | null;
  sarraf: Label;
  counts?: { parts: number; sent: number; confirmed: number };
  parts: OrderPartView[];
  escrow: { dealId: string } | null;
  /** Funded after its price lapsed (or was declined or cancelled): only given back. */
  late?: boolean;
  accounts?: { ends: string; holder: string; kind?: "sheba" | "card"; bank?: string }[];
  customer?: {
    handle: string | null;
    checkedName: { name: string; by: Label; method: string; checkedAt: number } | null;
    address?: Hex;
    accounts?: { ends: string; holder: string; bank: string }[];
  };
  needsReassign?: number[];
  pending?: { calls: EscrowCall[]; at: number } | null;
  fund?: { escrow: Hex; data: Hex; usdt: string; trancheId?: string };
}

export interface EscrowCall {
  fn: "assignPayer" | "splitPart" | "returnToOwner";
  args: string[];
}

export interface OrderTerms {
  sarraf: Label;
  rate: string | null;
  maxUsdt: string;
  perDealUsdt: string;
  left7dUsdt: string;
  maxWorkingDays: number;
  name: NameTerms;
  openOrder: string | null;
}

export interface PlanPart {
  rep: Hex;
  handle: string | null;
  role: "sarraf" | "branch" | "shop";
  method: OrderMethod;
  toman: string;
  account: string;
  customerAccount: string;
  day: number;
  payOn: number;
  arrivesAt: number;
}

export interface OrderPlan {
  rate: string;
  workingDays: number;
  finishBy: number;
  toman: string;
  parts: PlanPart[];
  shortfall: string;
  lateMethods: OrderMethod[];
  violations: string[];
  tooManyParts: boolean;
  days: number[];
  candidates: {
    rep: Hex;
    handle: string | null;
    role: "sarraf" | "branch" | "shop";
    accounts: { id: string; bank: string; kind: "personal" | "business"; pays: boolean; receives: boolean; hasNumber: boolean }[];
    capacity: string;
    methods: string[];
  }[];
  customerAccounts: string[];
}

export const useOrders = (refetchInterval: number | false = 5_000) =>
  useSessionQuery<{ orders: OrderView[] }>(["orders"], "/toman/orders", { refetchInterval });
export const useOrder = (id: string | null) =>
  useSessionQuery<OrderView>(["order", id], id ? `/toman/orders/${encodeURIComponent(id)}` : null, { refetchInterval: 4_000 });
export const useOrderTerms = (direction: OrderDirection) =>
  useSessionQuery<OrderTerms>(["order-terms", direction], `/toman/order/terms?direction=${direction}`, { refetchInterval: 20_000 });
export const useOrderPlan = (id: string | null, rate: string, days: number) =>
  useSessionQuery<OrderPlan>(["order-plan", id, rate, days], id ? `/toman/orders/${encodeURIComponent(id)}/plan?${rate ? `rate=${rate}&` : ""}days=${days}` : null);

// ------------------------------------------------------------------ disputes (stage 5)

export type DisputeRole = "payer" | "confirmer" | "judge" | "sarraf";
export type DisputeSide = "payer" | "confirmer";
export type DisputeWho = "customer" | "representative" | "sarraf";
export type DisputeOutcome = "judge1" | "judge2" | "split" | "payer-gave-way" | "confirmer-gave-way" | "paid" | "returned";

export interface DisputeJudge {
  slot: 1 | 2;
  name: string | null;
  isMe: boolean;
  turn: "now" | "later" | "over";
  from: number;
  until: number;
  /** Desks only. */
  address?: string;
}

export interface DisputeEvidence {
  id: string;
  side: DisputeSide | null;
  mine: boolean;
  kind: "image" | "note";
  text?: string;
  at: number;
  onChain: boolean;
  hasImage: boolean;
}

export interface DisputeView {
  dealId: string;
  partId: number;
  parts: number;
  flow: 1 | 2 | 3 | 4;
  ref: string;
  role: DisputeRole;
  side: DisputeSide | null;
  state: PartState;
  /** 0: opened by itself, nobody answered in time. */
  reason: 0 | 1 | 2 | 3 | 4 | null;
  /** "owner": the sarraf, when a customer buys its hawala from a representative. */
  openedBy: "me" | "other" | "owner" | "auto" | null;
  usdt: string;
  toman: string | null;
  rate: string;
  sides: { payer: DisputeWho; confirmer: DisputeWho; payee: DisputeWho; owner: DisputeWho };
  customer: { name: string | null; handle: string | null; checked: { by: string | null; method: string; at: number } | null };
  representative: { name: string | null; handle: string | null; isSarraf: boolean };
  sarraf: Label;
  /** The escrow's clock: deadlines below are in it. */
  chainNow: number;
  sentAt: number | null;
  /** While sent: when silence acts, and what it does then. */
  confirmBy: number | null;
  onSilence?: "release" | "dispute" | null;
  /** Confirmed by silence only and not paid out yet (see Silence.counted). */
  counted?: boolean;
  paused?: boolean;
  usuallyAnswers?: AnswerSpeed | null;
  disputedAt: number | null;
  evidenceUntil: number | null;
  judges: DisputeJudge[];
  refused: { byMe: string | null; byOther: string | null };
  drawPending: boolean;
  evidence: DisputeEvidence[];
  foreignEvidence: number;
  receipts: { n: number; by: "customer" | "representative"; codeLabel: string | null; code: string | null; hasImage: boolean; at: number }[];
  offers: { mine: { toPayee: string } | null; theirs: { toPayee: string; signature: Hex } | null };
  result: { toPayee: string; toOwner: string; by: DisputeOutcome; reason: string | null } | null;
  steps: { kind: string; at: number; by: string; slot: number | null; reason: number | null; amounts: { toPayee: string; toOwner: string } | null }[];
  can: { dispute: boolean; addEvidence: boolean; giveWay: "return" | "confirm" | null; refuse: boolean; split: boolean; decide: boolean; draw: boolean; pdf: boolean };
  refuseCalls?: { slot: 1 | 2; to: Hex; data: Hex }[];
  desk?: { escrow: string; payer: string; confirmer: string; payee: string; owner: string };
}

export interface DisputeListItem {
  dealId: string;
  partId: number;
  flow: 1 | 2 | 3 | 4;
  state: PartState;
  role: DisputeRole;
  judgeSlot: 1 | 2 | null;
  disputedAt: number;
  toman: string | null;
}

export const useDisputes = (refetchInterval: number | false = 8_000) =>
  useSessionQuery<{ disputes: DisputeListItem[]; judging?: { on: boolean; pool: number } | null }>(["disputes"], "/toman/disputes", { refetchInterval });

export const useDispute = (dealId: string | null, partId: number | null) =>
  useSessionQuery<DisputeView>(["dispute", dealId, partId], dealId !== null && partId !== null ? `/toman/disputes/${dealId}/${partId}` : null, { refetchInterval: 5_000 });

/** The dispute page of one part. */
export const disputeLink = (dealId: string | bigint, partId: number, desk = false) => `${desk ? "/desk/judge" : "/toman-dispute"}?deal=${String(dealId)}&part=${partId}`;

/** The evidence file (a PDF) behind the read session, saved under its own name. */
export async function downloadEvidenceFile(dealId: string, partId: number): Promise<void> {
  const res = await fetch(`${INDEXER_URL}/toman/disputes/${dealId}/${partId}/pdf`, { headers: rampSessionHeaders() });
  if (!res.ok) {
    const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new TomanError(res.status, typeof b.code === "string" ? b.code : undefined, b);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `dovizir-evidence-${dealId}-${partId + 1}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** One side signs the split it agrees to (TomanEscrow's own EIP-712 domain) and shares it. */
export function useSplitSigner() {
  const { signTypedDataAsync } = useSignTypedData();
  const session = useRampSession();
  return async function signSplit(dealId: string, partId: number, toPayee: bigint, escrow: Hex) {
    const typed = buildTomanSplitTypedData(BigInt(dealId), BigInt(partId), toPayee, getChainId(), escrow);
    const signature = await signTypedDataAsync(typed as never);
    await session.ensure();
    return tomanCall<DisputeView>(`/toman/disputes/${dealId}/${partId}/split`, { toPayee: toPayee.toString(), signature });
  };
}

// ------------------------------------------------------------------ silence is receipt: who must answer

export interface WaitingAnswer extends Silence {
  dealId: string;
  partId: number;
  usdt: string;
  sentAt: number;
  /** Null: the escrow has this deal, the server has no record of it. */
  flow: 1 | 2 | 3 | 4 | null;
  ref?: string;
  as?: DisputeWho;
  toman?: string | null;
  hasReceipt?: boolean;
  /** I already sent this transfer back: only "Not received" stops the release. */
  sentBack?: boolean;
}
export interface MyAnswers {
  waiting: WaitingAnswer[];
  /** A sarraf's: its hawala, its representative's answer, near the release or past it. */
  owned: (WaitingAnswer & { representative: string | null })[];
  mine: { usually: AnswerSpeed | null; streak: number };
}

/**
 * What waits for my answer. The list needs a read session, which lives in
 * memory only, and the home never starts one by itself: without one the server
 * tells how many payments wait for this account and the first time, nothing more.
 */
export function useAnswers() {
  const { address } = useAccount();
  const session = () => !!rampSessionFor(address);
  const signedIn = useSyncExternalStore(onRampSession, session, session); // also when something else on the screen signs in
  const list = useQuery({
    queryKey: ["toman", address, "answers"],
    enabled: !!address && signedIn,
    retry: false,
    refetchInterval: 15_000,
    queryFn: () => tomanCall<MyAnswers>("/toman/answers"),
  });
  const count = useQuery({
    queryKey: ["toman", address, "waiting"],
    enabled: !!address && !signedIn,
    retry: 1,
    refetchInterval: 60_000,
    queryFn: () => tomanCall<{ count: number; releaseAt: number | null }>(`/toman/waiting/${address}`),
  });
  return { signedIn, list: signedIn ? list.data : undefined, count: signedIn ? undefined : count.data };
}

/** The deal's own screen, for the side that receives the toman. */
export function dealLink(flow: 1 | 2 | 3 | 4, ref: string, as: DisputeWho): string {
  const id = encodeURIComponent(ref);
  if (as === "sarraf") return `/desk/large-orders?id=${id}`;
  if (as === "representative") return "/representative";
  return flow === 1 ? `/sell-toman?sale=${id}` : flow === 2 ? `/buy-toman?p=${id}` : `/large-toman?order=${id}`;
}

/** The person closed the fingerprint or wallet prompt: nothing was sent, and nothing is wrong. */
export class AnswerCancelled extends Error {}

/**
 * "Not received": dispute() from the receiver's own account; if that step
 * fails (an empty tank, a sarraf that removed them), the same answer signed
 * and sent by the server's key. Returns how it went out. `signs` false: the
 * sarraf whose hawala it is, which answers from its own account only.
 */
export function useNotReceived(signs = true) {
  const { writeContractAsync } = useWriteContract();
  const publicClient = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const session = useRampSession();
  return async function notReceived(dealId: string, partId: number, reason: 1 | 2 | 3 | 4): Promise<"sent" | "relayed"> {
    try {
      const hash = await writeContractAsync({
        address: TOMAN_ESCROW_ADDRESS,
        abi: tomanEscrowAbi,
        functionName: "dispute",
        args: [BigInt(dealId), BigInt(partId), reason, zeroHash],
      } as never);
      const r = await publicClient!.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error("reverted");
      await tomanCall(`/toman/disputes/${dealId}/${partId}/sync`, {}).catch(() => {});
      return "sent";
    } catch (e) {
      if (isCancelled(e)) throw new AnswerCancelled();
      if (!signs) throw e;
    }
    const typed = buildTomanNotReceivedTypedData(BigInt(dealId), BigInt(partId), reason, getChainId(), TOMAN_ESCROW_ADDRESS);
    let signature: Hex;
    try {
      signature = await signTypedDataAsync(typed as never);
    } catch (e) {
      throw isCancelled(e) ? new AnswerCancelled() : e;
    }
    await session.ensure(true);
    await tomanCall(`/toman/disputes/${dealId}/${partId}/not-received`, { reason, signature });
    return "relayed";
  };
}
