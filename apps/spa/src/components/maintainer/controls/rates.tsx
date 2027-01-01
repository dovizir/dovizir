"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import { Card, Field, Row, inputCls } from "@/components/v1d-ui";
import { useChargeRate, useFeeDate, useRedeemRate } from "@/components/desk/issuance-fee";
import { guardAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { MAX_FEE_BPS, MAX_REDEEM_BPS, bpsPercent } from "@/lib/v1d/issuance-fee";
import { ConfirmAction } from "./confirm";
import { FEE_NOTICE_S, factsOf, type Check } from "./rules";
import { ltr, useChainNow } from "./shared";

const pct = (bps: bigint) => ltr(`${bpsPercent(bps)}%`);

const KINDS = {
  deposit: { testid: "admin-issuance-fee", useRate: useChargeRate, queryKey: "charge-rate", max: MAX_FEE_BPS, raise: "raiseIssuanceFee", lower: "lowerIssuanceFee", now: "issuanceFeeBps", next: "pendingFeeBps", nextAt: "pendingFeeAt" },
  redeem: { testid: "admin-redeem-fee", useRate: useRedeemRate, queryKey: "redeem-rate", max: MAX_REDEEM_BPS, raise: "raiseRedeemFee", lower: "lowerRedeemFee", now: "redeemFeeBps", next: "pendingRedeemBps", nextAt: "pendingRedeemAt" },
} as const;

/** A fee rate: raising it (30 days' notice) or lowering it (at once). */
export function RateCard({ kind }: { kind: keyof typeof KINDS }) {
  const k = KINDS[kind];
  const t = useTranslations("fee");
  const tm = useTranslations("maintainer.controls.rates");
  const a = useV1();
  const pc = usePublicClient();
  const chainNow = useChainNow();
  const date = useFeeDate();
  const qc = useQueryClient();
  const [v, setV] = useState("");
  const q = k.useRate();
  const title = kind === "deposit" ? t("title") : t("redeemTitle");
  const hint = kind === "deposit" ? t("adminHint") : t("redeemHint");
  if (!q.data) return <Card title={title} hint={hint}><p className="text-sm text-muted">{q.isError ? t("unreadable") : t("loading")}</p></Card>;
  const { bps: rate, pending } = q.data;
  const next = /^\d{1,2}$/.test(v) ? BigInt(v) : null;
  const up = next !== null && next > rate;
  const check = async (): Promise<Check> => {
    const g = { address: a.protocolGuard, abi: guardAbi } as const;
    const [now, planned, plannedAt, at] = await Promise.all([
      pc!.readContract({ ...g, functionName: k.now }), pc!.readContract({ ...g, functionName: k.next }),
      pc!.readContract({ ...g, functionName: k.nextAt }), chainNow(),
    ]);
    const args = { rate: pct(next!), now: pct(now) };
    return { ok: true, facts: factsOf(kind, next, now, planned, plannedAt), text: up ? tm(`${kind}Raise`, { ...args, date: date(at + FEE_NOTICE_S) }) : tm(`${kind}Lower`, args) };
  };
  return (
    <Card title={title} hint={hint}>
      <div data-testid={k.testid} className="flex flex-col gap-md">
        <div>
          <Row label={t("adminRate")} value={`${bpsPercent(rate)}%`} />
          {pending ? <p className="py-xs text-xs text-danger">{t("pending", { rate: pct(pending.bps), date: date(pending.at) })}</p> : null}
        </div>
        <Field label={t("adminNewRate")}>
          <input dir="ltr" inputMode="numeric" className={inputCls} value={v} onChange={(e) => setV(e.target.value)} />
        </Field>
        {next !== null ? <p className="text-xs text-foreground">{pct(next)}</p> : null}
        <p className="text-xs text-muted">{t("adminRules", { ceiling: pct(k.max) })}</p>
        <ConfirmAction label={up ? t("adminRaise") : t("adminLower")} testid={`${k.testid}-set`} check={check}
          disabled={next === null || next === rate || next > k.max}
          call={{ address: a.protocolGuard, abi: guardAbi, functionName: up ? k.raise : k.lower, args: [next] }}
          onDone={() => { setV(""); void qc.invalidateQueries({ queryKey: [k.queryKey] }); }} />
      </div>
    </Card>
  );
}
