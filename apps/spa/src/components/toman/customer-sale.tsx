"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { iouTokenAbi, tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Msg, TxStatus, btn2Cls, btnCls } from "@/components/v1d-ui";
import { Countdown, FinishReport, Toman, Usdt, useNow, useTomanErrorText } from "@/components/toman/ui";
import { useAddresses, useIouBalance } from "@/lib/hooks";
import { useTx } from "@/lib/v1d/use-v1d";
import { useReportedTx } from "@/lib/v1d/use-reported-tx";
import { tomanCall, tomanImage, type SaleView } from "@/lib/toman/api";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";
import { ProblemLink } from "@/components/toman/problem-link";
import { BeforeFunding, NotReceived, SilenceNote } from "@/components/toman/answer";

/** The receipt the representative attached: its tracking code and picture. */
export function ReceiptView({ sale }: { sale: SaleView }) {
  const t = useTranslations("toman.sale");
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!sale.receipt?.hasImage) return;
    let url: string | null = null;
    void tomanImage(`/toman/sales/${sale.id}/receipt`)
      .then((u) => setSrc((url = u)))
      .catch(() => setSrc(null));
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [sale.id, sale.receipt?.hasImage]);
  if (!sale.receipt) return null;
  return (
    <div className="flex flex-col gap-sm rounded-md bg-surface-alt p-md" data-testid="sale-receipt">
      <p className="text-sm text-foreground">
        <span className="text-muted">{sale.receipt.codeLabel}: </span>
        <bdi dir="ltr" className="font-mono font-semibold">{sale.receipt.code}</bdi>
      </p>
      {src ? <img src={src} alt={t("receiptAlt")} className="max-h-80 w-full rounded-md object-contain" /> : null}
      <p className="text-xs text-muted">{t("receiptIsEvidence")}</p>
    </div>
  );
}

/** A dispute link for each part marked sent or in dispute (both sides of a sale). */
export function SaleProblems({ sale }: { sale: SaleView }) {
  if (!sale.escrow) return null;
  const parts = sale.escrow.parts;
  return (
    <>
      {parts.map((p) => (
        <ProblemLink key={p.id} dealId={sale.escrow!.dealId} partId={p.id} state={p.state} counted={p.counted} of={parts.length} />
      ))}
    </>
  );
}

/** Who gets the hawala: the sarraf for its toman, the representative for its own. */
export function HawalaSplit({ sale }: { sale: SaleView }) {
  const t = useTranslations("toman.sale");
  return (
    <div className="flex flex-col gap-xs text-sm">
      <p className="flex flex-wrap justify-between gap-sm">
        <span className="text-muted">{t("toSarraf")}</span>
        <Usdt value={sale.toSarrafUsdt} />
      </p>
      {BigInt(sale.toRepUsdt) > 0n ? (
        <p className="flex flex-wrap justify-between gap-sm">
          <span className="text-muted">{t("toRep")}</span>
          <Usdt value={sale.toRepUsdt} />
        </p>
      ) : null}
    </div>
  );
}

/** The customer's side of one sale, from the request to "I received the toman". */
export function CustomerSale({ sale }: { sale: SaleView }) {
  const t = useTranslations("toman.sale");
  const ta = useTranslations("toman.answer");
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const { byTranche } = useIouBalance();
  const tx = useTx();
  const now = useNow();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["toman"] });

  async function sync(txHash?: string) {
    await tomanCall(`/toman/sales/${sale.id}/sync`, txHash ? { txHash } : {});
    await refresh();
  }
  async function run(f: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await f();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const funding = useReportedTx(`toman.sale.${sale.id}`, sync);
  const usdt = BigInt(sale.usdt);
  const tranche = byTranche.find((x) => x.balance >= usdt);
  async function fund() {
    if (!sale.fund || !tranche || !address) return;
    await funding.send({
      address: addresses.iouToken,
      abi: iouTokenAbi,
      functionName: "safeTransferFrom",
      args: [address, sale.fund.escrow, tranche.id, BigInt(sale.fund.usdt), sale.fund.data],
    });
  }
  async function eachPart(state: "sent" | "waiting", functionName: "confirm" | "settle") {
    if (!sale.escrow) return;
    for (const p of sale.escrow.parts.filter((x) => x.state === state)) {
      const hash = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName, args: [BigInt(sale.escrow.dealId), BigInt(p.id)] });
      if (!hash) return;
    }
    await sync();
  }

  const own = BigInt(sale.fromOwnToman) > 0n;
  return (
    <Card title={t("title")}>
      <div className="flex flex-col gap-md" data-testid="sale" data-state={sale.state}>
        <div className="flex flex-col gap-xs text-sm">
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("youSell")}</span>
            <Usdt value={sale.usdt} />
          </p>
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("youGet")}</span>
            <span className="font-bold text-foreground">
              <Toman value={sale.toman} testId="sale-toman" />
            </span>
          </p>
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("at")}</span>
            <span dir="auto">
              {sale.representative.handle ? <bdi dir="ltr">@{sale.representative.handle}</bdi> : t(`kind.${sale.representative.kind}`)} ·{" "}
              {sale.sarraf.name ?? (sale.sarraf.handle ? `@${sale.sarraf.handle}` : t("aSarraf"))}
            </span>
          </p>
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("method")}</span>
            <span>{t(`methods.${sale.method}`)}</span>
          </p>
        </div>

        {sale.state === "asking" ? (
          <>
            <Msg>
              {own ? t("askingOwn", { name: sale.representative.handle ? `@${sale.representative.handle}` : t(`kind.${sale.representative.kind}`) }) : t("asking")}
            </Msg>
            {own ? (
              <p className="text-xs text-muted">
                {t("ownPart")} <Toman value={sale.fromOwnToman} />
              </p>
            ) : null}
            {sale.answerBy ? (
              <p className="text-sm text-muted">
                {t("answerWithin")} <Countdown until={sale.answerBy} />
              </p>
            ) : null}
          </>
        ) : null}

        {sale.state === "accepted" ? (
          <>
            <Msg tone="success">{t("accepted")}</Msg>
            <HawalaSplit sale={sale} />
            <p className="text-xs text-muted">{t("escrowNote")}</p>
            <BeforeFunding />
            {!tranche ? <Msg tone="danger">{t("notEnough")}</Msg> : null}
            <button type="button" className={btnCls} data-testid="sell-confirm" disabled={busy || !tranche || !sale.fund || funding.locked || funding.unreported} onClick={() => run(fund)}>
              {t("confirm")}
            </button>
            {sale.fundBy ? (
              <p className="text-xs text-muted">
                {t("confirmWithin")} <Countdown until={sale.fundBy} />
              </p>
            ) : null}
          </>
        ) : null}

        {sale.state === "funded" ? (
          <>
            <Msg>{t("funded")}</Msg>
            {sale.payBy && now < sale.payBy ? (
              <p className="text-sm text-muted">
                {t("payWithin")} <Countdown until={sale.payBy} />
              </p>
            ) : null}
            {sale.payBy && now >= sale.payBy ? (
              <>
                <Msg tone="danger">{t("late")}</Msg>
                <button type="button" className={btn2Cls} data-testid="sale-take-back" disabled={busy || tx.state.status === "pending"} onClick={() => run(() => eachPart("waiting", "settle"))}>
                  {t("takeBack")}
                </button>
              </>
            ) : null}
          </>
        ) : null}

        {sale.state === "sent" ? (
          <>
            <Msg>{t("sent")}</Msg>
            <ReceiptView sale={sale} />
            {!sale.receipt ? <Msg tone="danger">{ta("noReceipt")}</Msg> : null}
            <p className="text-sm font-medium text-foreground">{t("checkSms")}</p>
            <SilenceNote silence={sale.silence} mine />
            <button type="button" className={btnCls} data-testid="sale-received" disabled={busy || tx.state.status === "pending"} onClick={() => run(() => eachPart("sent", "confirm"))}>
              {t("received")}
            </button>
            {/* One payment covers every part of the sale: so does its answer. */}
            <NotReceived
              parts={(sale.escrow?.parts ?? []).filter((x) => x.state === "sent" || x.counted).map((x) => ({ dealId: sale.escrow!.dealId, partId: x.id }))}
              onDone={() => sync()}
            />
            <p className="text-xs text-muted">{t("notYet")}</p>
            <SaleProblems sale={sale} />
          </>
        ) : null}

        {sale.state === "done" ? (
          <>
            <Msg tone="success">{t("done")}</Msg>
            <HawalaSplit sale={sale} />
            <ReceiptView sale={sale} />
          </>
        ) : null}
        {sale.state === "declined" ? <Msg tone="danger">{t("declined")}</Msg> : null}
        {sale.state === "expired" ? <Msg tone="danger">{t(sale.searching || funding.unreported || funding.locked ? "searching" : "expired")}</Msg> : null}
        <FinishReport unreported={funding.unreported} busy={busy} onFinish={() => run(funding.again)} />
        {sale.state === "returned" ? <Msg>{t("returned")}</Msg> : null}
        {sale.state === "disputed" ? (
          <>
            <Msg tone="danger">{t("disputed")}</Msg>
            <SaleProblems sale={sale} />
          </>
        ) : null}

        {/* The sale's own state says what happened; only a transaction still on its way or failed needs a line. */}
        {tx.state.status === "error" || (tx.state.status === "pending" && ["accepted", "funded", "sent"].includes(sale.state)) ? <TxStatus state={tx.state} /> : null}
        {funding.state.status === "error" || (funding.state.status === "pending" && ["accepted", "expired"].includes(sale.state)) ? <TxStatus state={funding.state} /> : null}
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}
