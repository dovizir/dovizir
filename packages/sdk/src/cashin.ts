/**
 * Shop cash-in (v1.1, feature-flagged; docs/design/shop-cash-in.md): a member
 * shop gives a customer hawala for rial cash. The money is an ordinary IOU
 * transfer; these signatures only bind the off-chain order to the people in it.
 *
 *   action        signer     orderId    payload
 *   "settings"    sarraf     shop addr  cashInSettingsPayload(...)
 *   "confirm"     customer   order id   cashInOrderPayload(...)  (the exact amounts)
 *   "cash"        shop       order id   cashInOrderPayload(...)
 *   "cancel"      shop|cust  order id   ""
 *   "dispute"     shop|cust  order id   the reason code
 *   "resolve"     sarraf     order id   "release"
 */
import type { Address } from "viem";
import { deploymentDomain } from "./domain";

export const CASH_IN_DOMAIN_NAME = "Dovizir Shop Cash-in";
export const CASH_IN_DOMAIN_VERSION = "1";
export const CASH_IN_TTL_SECONDS = 300;
export const CASH_IN_MAX_TTL_SECONDS = 600;

export type CashInActionName = "settings" | "confirm" | "cash" | "cancel" | "dispute" | "resolve";

export interface CashInAction {
  party: Address;
  orderId: string;
  action: CashInActionName;
  payload: string;
  expiresAt: bigint;
}

export function buildCashInTypedData(a: CashInAction, chainId: number, guard: Address) {
  return {
    domain: deploymentDomain(CASH_IN_DOMAIN_NAME, CASH_IN_DOMAIN_VERSION, chainId, guard),
    types: {
      CashInAction: [
        { name: "party", type: "address" },
        { name: "orderId", type: "string" },
        { name: "action", type: "string" },
        { name: "payload", type: "string" },
        { name: "expiresAt", type: "uint256" },
      ],
    },
    primaryType: "CashInAction" as const,
    message: a,
  };
}

/** amount = 6dp USDT base units; fiatAmount = whole rials. */
export function cashInOrderPayload(o: { shop: string; customer: string; amount: string; fiat: string; fiatAmount: string }): string {
  return [o.shop.toLowerCase(), o.customer.toLowerCase(), o.amount, o.fiat, o.fiatAmount].join("|");
}

export function cashInSettingsPayload(s: { enabled: boolean; suspended: boolean; dailyLimit: string; commissionBps: number }): string {
  return [s.enabled ? 1 : 0, s.suspended ? 1 : 0, s.dailyLimit, s.commissionBps].join("|");
}

/** Rials for `amount` (6dp) at `sellRate` (rial per USDT) plus commission, rounded UP to a whole rial. */
export function cashInFiatAmount(amount: bigint, sellRate: string, commissionBps: number): bigint | null {
  const m = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(sellRate.trim());
  if (!m) return null;
  const rate6 = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  if (rate6 === 0n) return null;
  const num = amount * rate6 * BigInt(10_000 + commissionBps);
  const den = 1_000_000n * 1_000_000n * 10_000n;
  return (num + den - 1n) / den;
}
