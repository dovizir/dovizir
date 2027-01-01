"use client";

import { useTranslations } from "next-intl";
import { Card, Msg } from "@/components/v1d-ui";
import { Line, useCostTreasury } from "@/components/desk/issuance-fee";
import { useCostClaims } from "@/components/desk/cost-claims";
import { excess } from "../controls/rules";
import { usdt } from "../controls/shared";

/** What the treasury holds, what it owes, what is waiting, and what it keeps. */
export function TreasuryCard() {
  const t = useTranslations("maintainer.money.treasury");
  const tf = useTranslations("fee");
  const q = useCostTreasury();
  const claims = useCostClaims().data?.claims ?? [];
  if (!q.data) return <Card title={t("title")}>{q.isError ? <Msg tone="danger">{t("unreadable")}</Msg> : <p className="text-sm text-muted">…</p>}</Card>;
  const s = q.data;
  const waiting = claims.filter((c) => c.status === "voting").reduce((n, c) => n + c.amount, 0n);
  const short = s.due > s.held ? s.due - s.held : 0n;
  return (
    <Card title={t("title")} hint={t("hint")}>
      <div className="flex flex-col gap-xs text-sm" data-testid="treasury-figures">
        <Line strong label={t("free")} value={usdt(s.held)} />
        <Line label={t("owed")} value={usdt(s.due)} />
        <Line label={t("waiting")} value={usdt(waiting)} />
        {short ? <Msg tone="danger">{t("short", { amount: usdt(short) })}</Msg> : null}
        <div className="my-xs border-t border-border" />
        <Line label={t("year")} value={usdt(s.lastYear)} />
        <Line label={t("keep")} value={usdt(s.reserve)} />
        <Line label={t("toGive")} value={usdt(excess(s.held, s.reserve, s.due))} />
        <p className="text-xs text-muted">{t("keepHint")}</p>
        <div className="my-xs border-t border-border" />
        <Line label={t("credit")} value={usdt(s.allCredit)} />
        {s.refused ? <Line label={t("refused")} value={usdt(s.refused)} /> : null}
        <Line label={tf("redeemFees")} value={usdt(s.redeemFees)} />
        <Line label={tf("takenAll")} value={usdt(s.paidOut)} />
        <Line label={tf("toCharity")} value={usdt(s.charity)} />
        <Line label={tf("donated")} value={usdt(s.donated)} />
        <Line label={tf("unpaid")} value={usdt(s.sacrificed)} />
      </div>
    </Card>
  );
}
