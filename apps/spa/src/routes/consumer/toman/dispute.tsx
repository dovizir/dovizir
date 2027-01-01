/**
 * /toman-dispute: a member's disputes (no query), or one part's dispute
 * (?deal=&part=): the reason and evidence, the judges, giving way, the split
 * both sides sign, and the Persian evidence file.
 */
"use client";

import { useTranslations } from "next-intl";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { Card, Msg, btn2Cls } from "@/components/v1d-ui";
import { useTomanErrorText } from "@/components/toman/ui";
import { DisputeList, DisputeScreen } from "@/components/toman/dispute";
import { AwaitingAnswers } from "@/components/toman/answer";
import { disputeLink, useDispute, useDisputes } from "@/lib/toman/api";

export default function TomanDisputePage() {
  const t = useTranslations("toman.dispute");
  const errorText = useTomanErrorText();
  const [params] = useSearchParams();
  const deal = params.get("deal");
  const part = params.get("part");
  const one = deal && /^\d+$/.test(deal) && part && /^\d+$/.test(part);
  const list = useDisputes();
  const desk = ["sarraf", "judge"].includes(useDispute(one ? deal : null, one ? Number(part) : null).data?.role ?? "");
  // A notification that goes to both sides opens here; a sarraf's place for it is its desk.
  if (one && desk) return <Navigate to={disputeLink(deal, Number(part), true)} replace />;
  if (one)
    return (
      <div className="flex flex-col gap-lg">
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <Card>
          <DisputeScreen dealId={deal} partId={Number(part)} />
        </Card>
        <Link to="/toman-dispute" className={`${btn2Cls} text-center`} data-testid="dispute-back">
          {t("allMine")}
        </Link>
      </div>
    );
  const mine = (list.data?.disputes ?? []).filter((d) => d.role === "payer" || d.role === "confirmer");
  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("mine")}</h1>
      <AwaitingAnswers showMine />
      {list.isError ? <Msg tone="danger">{errorText(list.error)}</Msg> : list.data ? <DisputeList items={mine} /> : <p className="text-sm text-muted">…</p>}
      <p className="text-xs text-muted">{t("mineHint")}</p>
    </div>
  );
}
