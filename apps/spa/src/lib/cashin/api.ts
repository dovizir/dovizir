/**
 * Client for the indexer's /cashin routes. Every call carries the read session;
 * state changes add a CashInAction signature over exactly what is shown.
 */
import { useAccount, useSignTypedData } from "wagmi";
import {
  buildCashInTypedData,
  CASH_IN_TTL_SECONDS,
  cashInOrderPayload,
  cashInSettingsPayload,
  getChainId,
  getProtocolGuard,
  type CashInActionName,
} from "@dovizir/sdk";
import { INDEXER_URL } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { clearRampSession, rampSessionHeaders } from "@/lib/ramp-session";

export type CashInStatus =
  | "PENDING"
  | "CONFIRMED"
  | "CASH_RECEIVED"
  | "COMPLETED"
  | "CANCELLED"
  | "EXPIRED"
  | "DISPUTED";

export const ACTIVE_STATUSES: CashInStatus[] = ["PENDING", "CONFIRMED", "CASH_RECEIVED", "DISPUTED"];

export type DisputeReason = "not-sent" | "no-cash" | "wrong-amount" | "other";

export interface CashInOrder {
  id: string;
  sarraf: string;
  shop: string;
  customer: string | null;
  /** @handles for the screen; the addresses above only build the transfer. */
  shopHandle?: string | null;
  customerHandle?: string | null;
  amount: string;
  fiat: string;
  sellRate: string;
  commissionBps: number;
  fiatAmount: string;
  status: CashInStatus;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  cashAt: number | null;
  settleTx: string | null;
  disputeReason: string | null;
  resolvedAt: number | null;
  matchCode: string | null;
}

export interface CashInMe {
  fiat: string;
  limits: { perSale: string; customerDay: string; customerMonth: string; shopDay: string };
  customer: { usedDay: string; usedMonth: string };
  shop: {
    sarraf: string;
    suspended: boolean;
    dailyLimit: string;
    commissionBps: number;
    usedDay: string;
    sellRate: string | null;
  } | null;
}

export interface CashInShop {
  shop: string;
  shopHandle?: string | null;
  sarraf: string;
  enabled: boolean;
  suspended: boolean;
  dailyLimit: string;
  commissionBps: number;
  usedDay?: string;
}

/** A refused call; `code` picks the translated message (cashin.error.<code>). */
export class CashInError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) {
    super(message);
  }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${INDEXER_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...rampSessionHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && body === undefined) clearRampSession();
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    if (j.code === "session") clearRampSession();
    throw new CashInError(j.code ?? "generic", j.error ?? String(res.status), res.status);
  }
  return (await res.json()) as T;
}

export function useCashInApi() {
  const { address } = useAccount();
  const session = useRampSession();
  const { signTypedDataAsync } = useSignTypedData();

  const read = <T,>(path: string) => session.wrap(() => call<T>(path));

  async function sign(orderId: string, action: CashInActionName, payload: string) {
    if (!address) throw new Error("not connected");
    const expiresAt = Math.floor(Date.now() / 1000) + CASH_IN_TTL_SECONDS;
    const typed = buildCashInTypedData(
      { party: address, orderId, action, payload, expiresAt: BigInt(expiresAt) },
      getChainId(),
      getProtocolGuard(),
    );
    return { expiresAt, signature: await signTypedDataAsync(typed as never) };
  }

  async function act(o: CashInOrder, path: string, action: CashInActionName, payload: string, extra: object = {}) {
    await session.ensure();
    const auth = await sign(o.id, action, payload);
    return call<CashInOrder>(`/cashin/orders/${o.id}/${path}`, { auth, ...extra });
  }
  const amounts = (o: CashInOrder) => cashInOrderPayload({ ...o, customer: o.customer ?? address! });

  return {
    me: () => read<CashInMe>("/cashin/me"),
    order: (id: string) => read<CashInOrder>(`/cashin/orders/${id}`),
    orders: (role: "shop" | "customer" | "sarraf") => read<{ orders: CashInOrder[] }>(`/cashin/orders?role=${role}`),
    shops: () => read<{ shops: CashInShop[] }>("/cashin/shops"),
    create: async (amount: bigint, customer?: string) => {
      await session.ensure();
      return call<CashInOrder>("/cashin/orders", { amount: String(amount), ...(customer ? { customer } : {}) });
    },
    confirm: (o: CashInOrder) => act(o, "confirm", "confirm", amounts(o)),
    cashReceived: (o: CashInOrder) => act(o, "cash-received", "cash", amounts(o)),
    cancel: (o: CashInOrder) => act(o, "cancel", "cancel", ""),
    dispute: (o: CashInOrder, reason: DisputeReason) => act(o, "dispute", "dispute", reason, { reason }),
    release: (o: CashInOrder) => act(o, "resolve", "resolve", "release"),
    saveShop: async (s: { shop: string; enabled: boolean; suspended: boolean; dailyLimit: string; commissionBps: number }) => {
      await session.ensure();
      const payload = cashInSettingsPayload(s);
      const auth = await sign(s.shop.toLowerCase(), "settings", payload);
      return call<CashInShop>("/cashin/shops", { ...s, auth });
    },
  };
}
