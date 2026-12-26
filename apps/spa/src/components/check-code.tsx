"use client";

import { useLocale } from "next-intl";
import { formatCheckCode, getChainId, paymentCheckCode } from "@dovizir/sdk";

/**
 * The check code of an account, worked out on this phone from the address
 * itself: never a value a server sent (@dovizir/sdk paymentCheckCode).
 */
export function CheckCode({ address, testid, className = "text-2xl" }: { address: string; testid: string; className?: string }) {
  const locale = useLocale();
  return (
    <bdi dir="ltr" data-testid={testid} className={`font-mono font-bold tracking-widest text-foreground ${className}`}>
      {formatCheckCode(paymentCheckCode(getChainId(), address), locale)}
    </bdi>
  );
}
