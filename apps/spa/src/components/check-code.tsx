"use client";

import { useLocale } from "next-intl";
import { formatCheckCode, getChainId, paymentCheckCode } from "@dovizir/sdk";

/** Six digits two people compare aloud. */
export function CodeDigits({ code, testid, className = "text-2xl" }: { code: string; testid: string; className?: string }) {
  const locale = useLocale();
  return (
    <bdi dir="ltr" data-testid={testid} className={`font-mono font-bold tracking-widest text-foreground ${className}`}>
      {formatCheckCode(code, locale)}
    </bdi>
  );
}

/**
 * The check code of an account whose address this phone knows (its own, a
 * sarraf's, somebody asking to join), worked out here from the address itself.
 * Between two members the code comes from the server instead (CodeDigits): one
 * worked out from the address would let a payer find the address.
 */
export function CheckCode({ address, testid, className }: { address: string; testid: string; className?: string }) {
  return <CodeDigits code={paymentCheckCode(getChainId(), address)} testid={testid} className={className} />;
}
