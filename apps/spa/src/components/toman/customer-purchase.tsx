"use client";

import { ProblemLink } from "@/components/toman/problem-link";
import { BeforeMark, ReleaseNow, SilenceNote, UsuallyAnswers } from "@/components/toman/answer";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Msg, TxStatus, btn2Cls, btnCls } from "@/components/v1d-ui";
import { QrCode } from "@/components/notes/qr-code";
import { Countdown, ReceiptImage, ReceiptInput, Toman, Usdt, emptyReceipt, receiptBody, useNow, useTomanErrorText } from "@/components/toman/ui";
import { useTx } from "@/lib/v1d/use-v1d";
import { pickupLink, tomanCall, type PurchaseView } from "@/lib/toman/api";
import { useBankName } from "@/lib/toman/cards";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";

const ZERO32 = `0x${"0".repeat(64)}` as Hex;

/** The customer's side of one purchase: the code to show, the 15 minutes, "I paid" with the receipt, the hawala arriving. */
export function CustomerPurchase({ p }: { p: PurchaseView }) {
  const t = useTranslations("toman.purchase");
  const tw = useTranslations("toman.buy.ways");
  const errorText = useTomanErrorText();
  const bankName = useBankName();
  const qc = useQueryClient();
  const tx = useTx();
  const now = useNow();
  const [receipt, setReceipt] = useState(emptyReceipt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["toman"] });

  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await f();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function paid() {
    const r = await tomanCall<{ dealId: string; partId: number; receiptHash: Hex; codeHash: Hex }>(`/toman/purchases/${p.id}/paid`, receiptBody(receipt));
    const hash = await tx.send({
      address: TOMAN_ESCROW_ADDRESS,
      abi: tomanEscrowAbi,
      functionName: "markSent",
      args: [BigInt(r.dealId), BigInt(r.partId), r.receiptHash ?? ZERO32, r.codeHash ?? ZERO32],
    });
    if (hash) await tomanCall(`/toman/purchases/${p.id}/sync`, { txHash: hash });
  }
  async function giveBack() {
    if (!p.escrow) return;
    const hash = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "returnToOwner", args: [BigInt(p.escrow.dealId), 0n] });
    if (hash) await tomanCall(`/toman/purchases/${p.id}/sync`, { txHash: hash });
  }

  const rep = p.representative ? (p.representative.handle ? `@${p.representative.handle}` : t(`kind.${p.representative.kind}`)) : null;
  const way = p.way === "transfer" ? tw(p.transferBy === "pol" ? "pol" : "card") : tw(p.way);
  const needsReceipt = p.way !== "cash";
  const mine = p.receipts.find((r) => r.by === "customer");
  const theirs = p.receipts.find((r) => r.by === "representative");
  const late = p.payBy !== null && now >= p.payBy;
  const pending = tx.state.status === "pending";

  return (
    <Card title={t("title")}>
      <div className="flex flex-col gap-md" data-testid="purchase" data-state={p.state}>
        <div className="flex flex-col gap-xs text-sm">
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("youGet")}</span>
            <Usdt value={p.usdt} />
          </p>
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("youPay")}</span>
            {p.representative ? (
              <span className="font-bold text-foreground">
                <Toman value={p.toman} testId="purchase-toman" />
              </span>
            ) : (
              <span className="text-muted">{t("payAtScan")}</span>
            )}
          </p>
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("way")}</span>
            <span>{way}</span>
          </p>
          {rep ? (
            <p className="flex flex-wrap justify-between gap-sm">
              <span className="text-muted">{t("at")}</span>
              <span dir="auto">
                {rep}
                {p.sarraf ? ` · ${p.sarraf.name ?? (p.sarraf.handle ? `@${p.sarraf.handle}` : "")}` : ""}
              </span>
            </p>
          ) : null}
        </div>

        {p.state === "requested" && p.pickup ? (
          <div className="flex flex-col items-center gap-sm" data-testid="purchase-pickup" data-code={p.pickup}>
            <p className="text-sm font-medium text-foreground">{t("showCode")}</p>
            <QrCode value={pickupLink(p.pickup)} size={220} />
            <bdi dir="ltr" className="font-mono text-sm text-foreground">
              {p.pickup}
            </bdi>
            <p className="text-xs text-muted">{t("showCodeHint")}</p>
          </div>
        ) : null}
        {p.state === "requested" && !p.pickup ? <Msg>{t("waitingHold", { rep: rep ?? "" })}</Msg> : null}
        {p.state === "requested" && p.answerBy ? (
          <p className="text-sm text-muted">
            {t("codeFor")} <Countdown until={p.answerBy} />
          </p>
        ) : null}
        {p.state === "requested" ? (
          <button type="button" className={btn2Cls} data-testid="purchase-cancel" disabled={busy} onClick={() => run(() => tomanCall(`/toman/purchases/${p.id}/cancel`, {}))}>
            {t("cancel")}
          </button>
        ) : null}

        {p.sentBack ? (
          <>
            <Msg tone="danger">
              {t("sentBack")}{" "}
              {p.sentBack.code ? (
                <>
                  {p.sentBack.codeLabel}: <bdi dir="ltr" className="font-mono">{p.sentBack.code}</bdi>
                </>
              ) : null}
            </Msg>
            {p.sentBack.hasImage ? <ReceiptImage path={`/toman/purchases/${p.id}/receipt/back`} alt={t("sentBack")} /> : null}
          </>
        ) : null}

        {p.state === "held" ? (
          <>
            {/* The return is only the representative's word: the customer looks in the bank, and can still say "I paid". */}
            {p.sentBack ? <Msg>{t("sentBackCheck")}</Msg> : <Msg tone="success">{t("held")}</Msg>}
            {p.payBy && !late ? (
              <p className="text-sm text-muted">
                {t("payWithin")} <Countdown until={p.payBy} testId="purchase-countdown" />
              </p>
            ) : null}
            <p className="text-sm text-foreground" data-testid="purchase-how">
              {p.way === "cash"
                ? t("howCash")
                : p.way === "pos"
                  ? t("howPos")
                  : t("howTransfer", { bank: p.account ? bankName(p.account.bank) || p.account.bank : "—" })}
            </p>
            {p.way !== "cash" ? <Msg tone="danger">{t("ownName")}</Msg> : null}
            {late ? <Msg tone="danger">{t("late")}</Msg> : null}
            {!late ? (
              <>
                {needsReceipt ? <ReceiptInput value={receipt} onChange={setReceipt} testId="purchase-receipt" hint={p.way === "pos" ? t("receiptPos") : t("receiptTransfer")} /> : null}
                <BeforeMark cash={!needsReceipt} releases={!!receipt.image && receipt.code.trim().length >= 3} />
                <UsuallyAnswers speed={p.usuallyAnswers} />
                <button
                  type="button"
                  className={btnCls}
                  data-testid="purchase-paid"
                  disabled={busy || pending || (needsReceipt && !receipt.image && receipt.code.trim().length < 3)}
                  onClick={() => run(paid)}
                >
                  {t("iPaid")}
                </button>
                <button type="button" className={btn2Cls} data-testid="purchase-give-back" disabled={busy || pending} onClick={() => run(giveBack)}>
                  {t("notPaying")}
                </button>
              </>
            ) : null}
          </>
        ) : null}

        {p.state === "sent" ? (
          <>
            <Msg>{t("sent")}</Msg>
            <SilenceNote silence={p.silence} mine={false} />
            <ReleaseNow silence={p.silence} parts={p.escrow ? [{ dealId: p.escrow.dealId, partId: 0 }] : []} onDone={() => tomanCall(`/toman/purchases/${p.id}/sync`, {})} />
            <UsuallyAnswers speed={p.usuallyAnswers} />
            {p.escrow ? <ProblemLink dealId={p.escrow.dealId} partId={0} state={p.escrow.part} /> : null}
          </>
        ) : null}
        {mine && (mine.code || mine.hasImage) ? (
          <p className="text-xs text-muted" data-testid="purchase-my-receipt">
            {t("yourReceipt")} {mine.code ? <bdi dir="ltr" className="font-mono">{mine.code}</bdi> : null}
          </p>
        ) : null}

        {p.state === "done" ? (
          <>
            <Msg tone="success">{t("done")}</Msg>
            {theirs?.code ? (
              <p className="text-xs text-muted">
                {theirs.codeLabel}: <bdi dir="ltr" className="font-mono">{theirs.code}</bdi>
              </p>
            ) : null}
          </>
        ) : null}
        {p.state === "declined" ? <Msg tone="danger">{t("declined")}</Msg> : null}
        {p.state === "cancelled" ? <Msg>{t("cancelled")}</Msg> : null}
        {p.state === "expired" ? <Msg tone="danger">{t("expired")}</Msg> : null}
        {p.state === "returned" ? <Msg>{t("returned")}</Msg> : null}
        {p.state === "disputed" ? (
          <>
            <Msg tone="danger">{t("disputed")}</Msg>
            {p.escrow ? <ProblemLink dealId={p.escrow.dealId} partId={0} state={p.escrow.part} /> : null}
          </>
        ) : null}

        {tx.state.status === "error" || (pending && ["held", "sent"].includes(p.state)) ? <TxStatus state={tx.state} /> : null}
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}
