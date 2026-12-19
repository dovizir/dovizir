"use client";

import { useSearchParams } from "react-router-dom";
import { formatIou, IOU_DECIMALS } from "@dovizir/sdk";
import { V1cPay } from "@/components/v1c-pay";
import { parsePayInput, type PayTarget } from "@/lib/v1c/pay-link";

/**
 * v1: /pay?to=<address|@handle>&amount=<decimal>&memo=…
 *
 * Legacy seller QRs (/pay?shop=0x…&amount=<raw units>) ran the purchase
 * insurance payShop path, which v1 cuts. They degrade to a plain v1 payment to
 * that shop, with the amount converted from raw units to a decimal.
 */
export default function PayPage() {
  const [params] = useSearchParams();
  return <V1cPay initial={initialFromParams(params)} />;
}

export function initialFromParams(params: URLSearchParams): PayTarget {
  const shop = params.get("shop");
  if (shop && !params.get("to")) {
    let amount = "";
    try {
      const raw = BigInt(params.get("amount") ?? "");
      if (raw > 0n) amount = formatIou(raw, IOU_DECIMALS);
    } catch {
      /* malformed amount: let the payer type it */
    }
    return { to: shop, amount, memo: params.get("memo") ?? "" };
  }
  return parsePayInput(`/pay?${params.toString()}`);
}
