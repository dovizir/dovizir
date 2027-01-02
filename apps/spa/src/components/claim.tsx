"use client";

import { useState, type ReactNode } from "react";
import { formatIou, parseIou } from "@dovizir/sdk";
import { useTranslations } from "next-intl";
import { Card, Field, btnCls, inputCls } from "@/components/v1d-ui";
import { Amount } from "@/components/shop/ui";

/** Money an escrow could not deliver when it paid out (a shop order, a toman deal); a limit may only let part through. */
export function Claim({
  title,
  hint,
  owed,
  testId,
  busy = false,
  onClaim,
  children,
}: {
  title: string;
  hint: string;
  owed: bigint;
  testId: string;
  busy?: boolean;
  onClaim: (amount: bigint) => void;
  children?: ReactNode;
}) {
  const t = useTranslations("shopping");
  const [v, setV] = useState(() => formatIou(owed).replace(/,/g, ""));
  const amount = (() => {
    try {
      return parseIou(v);
    } catch {
      return 0n;
    }
  })();
  return (
    <Card title={title} hint={hint}>
      <div className="flex flex-col gap-sm">
        <p className="font-semibold text-foreground">
          <Amount value={owed} />
        </p>
        <Field label={t("claimAmount")}>
          <input inputMode="decimal" data-testid={`${testId}-amount`} className={inputCls} value={v} onChange={(e) => setV(e.target.value)} />
        </Field>
        <button type="button" data-testid={testId} className={btnCls} disabled={busy || amount <= 0n || amount > owed} onClick={() => onClaim(amount)}>
          {t("actClaim")}
        </button>
        {children}
      </div>
    </Card>
  );
}
