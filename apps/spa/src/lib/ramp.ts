/**
 * Client for the indexer's fiat-ramp endpoints (docs/design/fiat-ramp.md §2/§3):
 * indicative board rates, RFQ + firm quotes, and on/off-ramp orders + receipts.
 * Sits alongside lib/indexer.ts (the M1 read model); same base URL.
 */
import { INDEXER_URL } from "./indexer";
import { clearRampSession, rampSessionHeaders } from "./ramp-session";
import { computeRedeemSplit, type RampDirection } from "@dovizir/sdk";

/** How the fiat leg moves: card-to-card (shetab) or a bank transfer (sheba). */
export type PayMethod = "card" | "transfer";
export const PAY_METHODS: readonly PayMethod[] = ["card", "transfer"];

export type OrderStatus =
  | "OPEN"
  | "QUOTED"
  | "FIAT_CLAIMED"
  | "IOU_SENT"
  | "SETTLED"
  | "REJECTED";

export interface IndicativeRateRecord {
  sarraf: string;
  fiat: string;
  buyRate: string;
  sellRate: string;
  minUsdt: string;
  maxUsdt: string;
  effectiveFrom: number;
  nonce: number;
  signature: string;
  updatedAt: number;
}

export interface RfqRecord {
  id: string;
  sarraf: string;
  customer: string;
  direction: RampDirection;
  fiat: string;
  usdtAmount?: string;
  fiatAmount?: string;
  status: "pending" | "quoted";
  quoteId?: string;
  createdAt: number;
}

export interface FirmQuoteRecord {
  quoteId: string;
  rfqId: string;
  sarraf: string;
  customer: string;
  direction: RampDirection;
  fiat: string;
  usdtAmount: string;
  fiatAmount: string;
  validUntil: number;
  nonce: number;
  signature: string;
  createdAt: number;
}

export interface OrderRecord {
  id: string;
  quoteId: string;
  sarraf: string;
  customer: string;
  direction: RampDirection;
  fiat: string;
  usdtAmount: string;
  fiatAmount: string;
  status: OrderStatus;
  receiptId?: string;
  issueTx?: string;
  redeemTx?: string;
  sarrafBank?: string;
  customerBank?: string;
  /** Optional: older orders predate it. */
  payMethod?: PayMethod;
  /** Until when the customer may pay (or send the hawala) at this price. */
  payBy?: number;
  createdAt: number;
  updatedAt: number;
}

/** A refused ramp call; `status` is the HTTP code (401 = sign in again). */
export class RampError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "RampError";
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const session = rampSessionHeaders();
  const res = await fetch(`${INDEXER_URL}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...session, ...(init?.headers ?? {}) },
  });
  // A read refused for the token (expired, or the indexer restarted): sign in again next time.
  // POST /rfq and /orders are session-authenticated too (no signed action).
  const sessionAuthed = (init?.method ?? "GET") === "GET" || path === "/rfq" || path === "/orders";
  if (res.status === 401 && session.authorization && sessionAuthed) clearRampSession();
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* ignore */
    }
    throw new RampError(`ramp ${path}: ${msg}`, res.status);
  }
  return (await res.json()) as T;
}

export const ramp = {
  // rates
  listRates: (fiat?: string) =>
    req<{ rates: IndicativeRateRecord[] }>(`/rates${fiat ? `?fiat=${fiat}` : ""}`),
  getRate: (sarraf: string, fiat: string) =>
    req<IndicativeRateRecord | null>(`/rates/${sarraf}/${fiat}`),
  postRate: (body: unknown) =>
    req<{ ok: true }>(`/rates`, { method: "POST", body: JSON.stringify(body) }),

  // rfq
  createRfq: (body: {
    sarraf: string;
    customer: string;
    direction: RampDirection;
    fiat: string;
    usdtAmount?: string;
    fiatAmount?: string;
  }) => req<RfqRecord>(`/rfq`, { method: "POST", body: JSON.stringify(body) }),
  getRfq: (id: string) =>
    req<{ rfq: RfqRecord; quote?: FirmQuoteRecord }>(`/rfq/${id}`),
  listRfqs: (filter: { sarraf?: string; customer?: string }) => {
    const q = new URLSearchParams(filter as Record<string, string>).toString();
    return req<{ rfqs: RfqRecord[] }>(`/rfq${q ? `?${q}` : ""}`);
  },
  answerRfq: (id: string, body: unknown) =>
    req<{ ok: true; quoteId: string }>(`/rfq/${id}/quote`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // orders
  acceptQuote: (quoteId: string, customerBank?: string, payMethod?: PayMethod) =>
    req<OrderRecord>(`/orders`, {
      method: "POST",
      body: JSON.stringify({ quoteId, customerBank, payMethod }),
    }),
  getOrder: (id: string) =>
    req<{ order: OrderRecord; quote?: FirmQuoteRecord }>(`/orders/${id}`),
  listOrders: (filter: { sarraf?: string; customer?: string; status?: OrderStatus }) => {
    const q = new URLSearchParams(filter as Record<string, string>).toString();
    return req<{ orders: OrderRecord[] }>(`/orders${q ? `?${q}` : ""}`);
  },
  setBank: (id: string, body: { as: string; auth: RampAuth; sarrafBank?: string; customerBank?: string }) =>
    req<OrderRecord>(`/orders/${id}/bank`, { method: "POST", body: JSON.stringify(body) }),
  uploadReceipt: (id: string, body: { as: string; auth: RampAuth; mime: string; dataBase64: string }) =>
    req<{ order: OrderRecord; receipt: { id: string; hash: string }; verification: unknown }>(
      `/orders/${id}/receipt`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  reportIouSent: (id: string, body: { as: string; auth: RampAuth; txHash?: string }) =>
    req<OrderRecord>(`/orders/${id}/iou-sent`, { method: "POST", body: JSON.stringify(body) }),
  confirmOrder: (id: string, body: { as: string; auth: RampAuth; txHash?: string }) =>
    req<{ order: OrderRecord }>(`/orders/${id}/confirm`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  rejectOrder: (id: string, as: string, auth: RampAuth) =>
    req<OrderRecord>(`/orders/${id}/reject`, { method: "POST", body: JSON.stringify({ as, auth }) }),
  /** A 5-minute link to a receipt: via the read session, or a signed read-receipt (lib/ramp-auth.ts). */
  receiptLink: async (receiptId: string, auth?: RampAuth) =>
    `${INDEXER_URL}${(await req<{ url: string }>(`/receipts/${receiptId}/token`, { method: "POST", body: JSON.stringify({ auth }) })).url}`,
};

/** A signed RampAction (see lib/ramp-auth.ts useRampAuth). */
export interface RampAuth {
  party: string;
  expiresAt: number;
  signature: string;
}

/** Indicative fiat for a base-unit (6dp) USDT amount at a given fiat/USDT rate. */
export function indicativeFiat(usdtBaseUnits: bigint, rate: string): number {
  const usdt = Number(usdtBaseUnits) / 1e6;
  return Math.round(usdt * Number(rate));
}

/** Read a File as base64 (strips the data: URI prefix). */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** A usable posted rate: a finite number above zero, else null. */
function rateNumber(rate: string | null | undefined): number | null {
  if (rate == null || rate === "") return null;
  const n = Number(rate);
  return isFinite(n) && n > 0 ? n : null;
}

/**
 * Fiat equivalent of a base-unit (6dp) amount at a posted rate, or null when
 * there is no usable rate. Never 0-for-unknown: the caller shows nothing.
 */
export function fiatEquivalent(usdtBaseUnits: bigint, rate: string | null | undefined): number | null {
  const r = rateNumber(rate);
  if (r === null) return null;
  return indicativeFiat(usdtBaseUnits, String(r));
}

/** A whole-number amount in the locale's own digits (۱۲٬۳۴۵ in fa, 12,345 in en). */
export function formatLocaleNumber(n: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(n);
  } catch {
    return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  }
}

export interface CashOutBreakdown {
  /** Hawala the customer sends. */
  gross: bigint;
  /** Redemption fee at the rate in force (rounds down). */
  fee: bigint;
  /** What is cashed out after the fee. */
  net: bigint;
  /** Indicative fiat for the net at the posted rate; null without a rate. */
  fiatNet: number | null;
}

/**
 * Cash-out = redemption through the sarraf: the same fee ReservePool.redeem
 * charges (`bps` is the pool's rate now) comes off the gross, and the fiat is
 * for the net.
 */
export function cashOutBreakdown(gross: bigint, rate?: string | null, bps?: bigint): CashOutBreakdown {
  const split = computeRedeemSplit(gross < 0n ? 0n : gross, bps);
  return { ...split, fiatNet: fiatEquivalent(split.net, rate) };
}

/**
 * The desk's suggested fiat for an RFQ. Cash-in: the sell rate on the gross.
 * Cash-out: the buy rate on the amount NET of the redeem fee — the figure the
 * customer was shown on /cash-out (cashOutBreakdown().fiatNet).
 */
export function deskSuggestedFiat(
  direction: RampDirection,
  usdtBaseUnits: bigint,
  rates: { buyRate?: string | null; sellRate?: string | null } | null | undefined,
  bps?: bigint,
): number | null {
  if (!rates) return null;
  if (direction === "on-ramp") return fiatEquivalent(usdtBaseUnits, rates.sellRate);
  return cashOutBreakdown(usdtBaseUnits, rates.buyRate, bps).fiatNet;
}

/** 0.01 USDT in base units: a computed amount is given in whole cents, as it is shown. */
const CENT = 10_000n;
const BPS = 10_000n;

/** ceil(a / b) for a >= 0, b > 0. */
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** A posted rate as an exact fraction [numerator, denominator]; null when there is no usable one. */
function rateFraction(rate: string | null | undefined): [bigint, bigint] | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(rate ?? "");
  if (!m) return null;
  const num = BigInt(m[1]! + (m[2] ?? ""));
  return num > 0n ? [num, 10n ** BigInt(m[2]?.length ?? 0)] : null;
}

/** A whole, positive stored fiat amount (what a request may carry); null for anything else. */
export function wholeFiat(stored: string | null | undefined): bigint | null {
  if (!stored || !/^\d+$/.test(stored)) return null;
  const n = BigInt(stored);
  return n > 0n ? n : null;
}

/**
 * The reverse of cashOutBreakdown: the hawala (6dp) to send so that what is
 * left after the redeem fee is worth at least `fiat` (stored digits) at the buy
 * rate. Exact integers, rounded UP to a whole cent: rounding down would promise
 * more money than the rate gives. null without a usable amount or rate.
 */
export function hawalaForFiat(fiat: string | null | undefined, rate: string | null | undefined, bps: bigint): bigint | null {
  const want = wholeFiat(fiat);
  const r = rateFraction(rate);
  if (want === null || r === null || bps < 0n || bps >= BPS) return null;
  const net = ceilDiv(want * 1_000_000n * r[1], r[0]);
  return ceilDiv(ceilDiv(net * BPS, BPS - bps), CENT) * CENT;
}

/**
 * The desk's suggested hawala for a request that names only the local amount.
 * Cash-out: what the customer was shown (hawalaForFiat). Cash-in: the sell rate
 * on the amount, rounded down, as the desk hands the hawala out.
 */
export function deskSuggestedHawala(
  direction: RampDirection,
  fiat: string | null | undefined,
  rates: { buyRate?: string | null; sellRate?: string | null } | null | undefined,
  bps: bigint,
): bigint | null {
  if (direction === "off-ramp") return hawalaForFiat(fiat, rates?.buyRate, bps);
  const want = wholeFiat(fiat);
  const r = rateFraction(rates?.sellRate);
  if (want === null || r === null) return null;
  return ((want * 1_000_000n * r[1]) / r[0] / CENT) * CENT || null;
}

export type SarrafSource = "override" | "own" | "none";

/**
 * Which sarraf a cash-in/out talks to: a valid `?sarraf=` override (picked on
 * /rates) wins, else the member's own sponsoring sarraf, else none.
 */
export function pickSarraf(
  override: string | null | undefined,
  own: string | null | undefined,
): { sarraf: string; source: SarrafSource } {
  const o = override?.trim();
  if (o && /^0x[0-9a-fA-F]{40}$/.test(o)) return { sarraf: o, source: "override" };
  if (own && /^0x[0-9a-fA-F]{40}$/.test(own) && !/^0x0{40}$/.test(own)) {
    return { sarraf: own, source: "own" };
  }
  return { sarraf: "", source: "none" };
}
