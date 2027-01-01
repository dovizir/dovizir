/**
 * /desk/judge: disputes to judge. A certified sarraf agrees (or stops agreeing)
 * to judge others' toman disputes (setJudging on the escrow); the escrow draws
 * judges at random from those who agreed, never the deal's sarraf or the
 * customer's own. Here: the cases this desk was drawn for (the evidence and
 * the decision in its turn), and the disputes in its own deals, to follow.
 */
"use client";

import { useTranslations } from "next-intl";
import { Link, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Msg, TxStatus, btn2Cls, btnCls } from "@/components/v1d-ui";
import { useTomanErrorText } from "@/components/toman/ui";
import { DisputeList, DisputeScreen } from "@/components/toman/dispute";
import { AwaitingAnswers } from "@/components/toman/answer";
import { useTx } from "@/lib/v1d/use-v1d";
import { useDisputes } from "@/lib/toman/api";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";

/** Desks may see addresses; the member's screen of the same dispute never does. */
const judgeAddress = (address: string) => (
  <bdi dir="ltr" className="block break-all font-mono text-xs text-muted">
    {address}
  </bdi>
);

function Judging({ on, pool }: { on: boolean; pool: number }) {
  const t = useTranslations("toman.dispute");
  const qc = useQueryClient();
  const tx = useTx();
  async function toggle() {
    const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "setJudging", args: [!on] });
    if (h) await qc.invalidateQueries({ queryKey: ["toman"] });
  }
  return (
    <Card title={t("judgingTitle")}>
      <div className="flex flex-col gap-sm" data-testid="judging" data-on={on ? "1" : "0"}>
        <p className="text-sm text-foreground">{on ? t("judgingIsOn") : t("judgingIsOff")}</p>
        <p className="text-xs text-muted">{t("judgingHint")}</p>
        <p className="text-xs text-muted">{t("pool", { n: pool })}</p>
        <button type="button" className={on ? btn2Cls : btnCls} data-testid="judging-toggle" disabled={tx.state.status === "pending"} onClick={() => void toggle()}>
          {on ? t("judgingStop") : t("judgingStart")}
        </button>
        <TxStatus state={tx.state} />
      </div>
    </Card>
  );
}

export default function DeskJudgePage() {
  const t = useTranslations("toman.dispute");
  const errorText = useTomanErrorText();
  const [params] = useSearchParams();
  const deal = params.get("deal");
  const part = params.get("part");
  const list = useDisputes();
  if (deal && /^\d+$/.test(deal) && part && /^\d+$/.test(part))
    return (
      <div className="flex flex-col gap-lg">
        <h1 className="text-xl font-medium text-foreground">{t("deskTitle")}</h1>
        <Card>
          <DisputeScreen dealId={deal} partId={Number(part)} judgeAddress={judgeAddress} />
        </Card>
        <Link to="/desk/judge" className={`${btn2Cls} text-center`} data-testid="dispute-back">
          {t("allToJudge")}
        </Link>
      </div>
    );
  const all = list.data?.disputes ?? [];
  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("deskTitle")}</h1>
      <AwaitingAnswers />
      {list.isError ? <Msg tone="danger">{errorText(list.error)}</Msg> : null}
      {list.data?.judging ? <Judging on={list.data.judging.on} pool={list.data.judging.pool} /> : null}
      <Card title={t("toJudge")}>{list.data ? <DisputeList items={all.filter((d) => d.role === "judge")} desk /> : <p className="text-sm text-muted">…</p>}</Card>
      <Card title={t("inMyDeals")}>{list.data ? <DisputeList items={all.filter((d) => d.role !== "judge")} desk /> : <p className="text-sm text-muted">…</p>}</Card>
    </div>
  );
}
