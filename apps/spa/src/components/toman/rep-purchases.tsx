"use client";

/**
 * The representative's side of flow 2: the کارتخوان risks to accept, customers'
 * buy requests to hold (openFromFloat), a customer's code to scan, and
 * "Toman received" (the checked name ticked, the slip or number) or a
 * transfer from another name sent back.
 */
import { ProblemLink } from "@/components/toman/problem-link";
import { BeforeFunding, NotReceived, SilenceNote } from "@/components/toman/answer";
import { AnswerCancelled, useNotReceived } from "@/lib/toman/api";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { decodeFunctionData } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { V1cScanner } from "@/components/v1c-scanner";
import { Countdown, ReceiptImage, ReceiptInput, Toman, Usdt, emptyReceipt, receiptBody, useTomanErrorText } from "@/components/toman/ui";
import { useTx } from "@/lib/v1d/use-v1d";
import { tomanCall, usePurchases, useTomanSigner, type MyRep, type PurchaseView } from "@/lib/toman/api";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";

function useRun() {
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await f();
      await qc.invalidateQueries({ queryKey: ["toman"] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

const customerOf = (p: PurchaseView, fallback: string) =>
  p.customer?.checkedName?.name ?? (p.customer?.handle ? `@${p.customer.handle}` : fallback);

function useWay() {
  const tw = useTranslations("toman.buy.ways");
  return (p: PurchaseView) => (p.way === "transfer" ? tw(p.transferBy === "pol" ? "pol" : "card") : tw(p.way));
}

/** کارتخوان: shown and accepted (signed) once the sarraf switched it on. */
export function PosRisks({ rep }: { rep: MyRep }) {
  const t = useTranslations("toman.rp");
  const signer = useTomanSigner();
  const { busy, error, run } = useRun();
  if (!rep.representative.receives.includes("pos")) return null;
  const accepted = !!rep.representative.posAccepted;
  return (
    <Card title={t("posTitle")}>
      <div className="flex flex-col gap-sm" data-testid="rep-pos" data-accepted={accepted ? "1" : "0"}>
        <ul className="list-disc ps-lg text-sm text-foreground">
          <li>{t("posRisk1")}</li>
          <li>{t("posRisk2")}</li>
        </ul>
        <p className="text-xs text-muted">{t("posOnItsWay")}</p>
        {accepted ? (
          <Msg tone="success">{t("posAccepted")}</Msg>
        ) : (
          <button type="button" className={btnCls} data-testid="rep-pos-accept" disabled={busy} onClick={() => run(() => signer.acceptPos())}>
            {t("posAccept")}
          </button>
        )}
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

/** A buy request: hold the hawala for the customer (the app sends openFromFloat), or decline. */
function HoldRow({ p }: { p: PurchaseView }) {
  const t = useTranslations("toman.rp");
  const way = useWay();
  const tx = useTx();
  const { busy, error, run } = useRun();
  async function hold() {
    if (!p.hold) return;
    const call = decodeFunctionData({ abi: tomanEscrowAbi, data: p.hold.data });
    if (call.functionName !== "openFromFloat") return;
    const hash = await tx.send({ address: p.hold.escrow, abi: tomanEscrowAbi, functionName: "openFromFloat", args: call.args as readonly unknown[] });
    if (hash) await tomanCall(`/toman/purchases/${p.id}/sync`, { txHash: hash });
  }
  return (
    <li className="flex flex-col gap-sm py-md" data-testid="rep-buy-request" data-state={p.state}>
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="font-medium text-foreground" dir="auto">{customerOf(p, t("customer"))}</span>
        <span className="font-bold">
          <Toman value={p.toman} />
        </span>
      </p>
      <p className="text-xs text-muted">
        {way(p)} · <Usdt value={p.usdt} />
        {p.customer?.checkedName ? ` · ${t("checkedBy", { sarraf: p.customer.checkedName.by.name ?? "—" })}` : ""}
      </p>
      {p.answerBy ? (
        <p className="text-xs text-muted">
          {t("holdWithin")} <Countdown until={p.answerBy} />
        </p>
      ) : null}
      <p className="text-xs text-muted">{t("holdHint")}</p>
      <BeforeFunding />
      <div className="flex gap-sm">
        <button type="button" className={btnCls} data-testid="rep-hold" disabled={busy || !p.hold || tx.state.status === "pending"} onClick={() => run(hold)}>
          {t("hold")}
        </button>
        <button type="button" className={btn2Cls} data-testid="rep-decline" disabled={busy} onClick={() => run(() => tomanCall(`/toman/purchases/${p.id}/answer`, { accept: false }))}>
          {t("decline")}
        </button>
      </div>
      {tx.state.status === "error" || tx.state.status === "pending" ? <TxStatus state={tx.state} /> : null}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </li>
  );
}

/** "Toman received": the checked name, the amount, the way; the slip (کارتخوان) or nothing (cash); then confirm on chain. */
function ReceiveRow({ p }: { p: PurchaseView }) {
  const t = useTranslations("toman.rp");
  const ta = useTranslations("toman.answer");
  const way = useWay();
  const tx = useTx();
  const { busy, error, run } = useRun();
  const answer = useNotReceived();
  const [matches, setMatches] = useState(false);
  const [receipt, setReceipt] = useState(emptyReceipt);
  const [backCode, setBackCode] = useState("");
  const [backing, setBacking] = useState(false);
  const theirs = p.receipts.find((r) => r.by === "customer");
  const name = p.customer?.checkedName?.name ?? null;

  async function received() {
    const r = await tomanCall<{ dealId: string; partId: number }>(`/toman/purchases/${p.id}/received`, {
      ...(p.way !== "cash" ? { nameMatches: matches } : {}),
      ...receiptBody(receipt),
    });
    const hash = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "confirm", args: [BigInt(r.dealId), BigInt(r.partId)] });
    if (hash) await tomanCall(`/toman/purchases/${p.id}/sync`, { txHash: hash });
  }
  /** The transfer went back: on a payment already marked, silence would still release the hawala, so it is answered in the same step. */
  async function sendBack() {
    await tomanCall(`/toman/purchases/${p.id}/sent-back`, { code: backCode.trim(), codeLabel: "کد پیگیری" });
    if (p.state === "sent" && p.escrow)
      await answer(p.escrow.dealId, 0, 3).catch((e) => {
        if (!(e instanceof AnswerCancelled)) throw e; // closed the prompt: the row stays, with "Not received"
      });
  }
  const ready = p.way === "cash" || (matches && (p.way !== "pos" || !!receipt.image || receipt.code.trim().length >= 3));

  return (
    <li className="flex flex-col gap-md py-md" data-testid="rep-receive" data-way={p.way} data-state={p.state}>
      <p className="text-sm font-semibold text-foreground">{t("receiveTitle")}</p>
      {p.unrequested ? <Msg tone="danger">{t("unrequested")}</Msg> : null}
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="text-muted">{t("amount")}</span>
        <span className="text-lg font-bold">
          <Toman value={p.toman} testId="rep-receive-toman" />
        </span>
      </p>
      <p className="text-xs text-muted">
        {way(p)} · <Usdt value={p.usdt} />
      </p>
      <div className="rounded-md bg-surface-alt p-md">
        <p className="text-xs text-muted">{t("checkedName")}</p>
        <p className="text-base font-semibold text-foreground" dir="auto" data-testid="rep-receive-name">
          {name ?? "—"}
        </p>
        {p.customer?.checkedName ? <p className="text-xs text-muted">{t("checkedBy", { sarraf: p.customer.checkedName.by.name ?? "—" })}</p> : null}
      </div>
      {p.payBy ? (
        <p className="text-xs text-muted">
          {p.state === "sent" ? t("customerPaid") : t("payWithin")} {p.state !== "sent" ? <Countdown until={p.payBy} /> : null}
        </p>
      ) : null}
      {theirs ? (
        <div className="flex flex-col gap-xs rounded-md bg-surface-alt p-md" data-testid="rep-customer-receipt">
          <p className="text-xs text-muted">{t("customerReceipt")}</p>
          {theirs.code ? (
            <p className="text-sm">
              {theirs.codeLabel}: <bdi dir="ltr" className="font-mono font-semibold">{theirs.code}</bdi>
            </p>
          ) : null}
          {theirs.hasImage ? <ReceiptImage path={`/toman/purchases/${p.id}/receipt/customer`} alt={t("customerReceipt")} /> : null}
        </div>
      ) : null}
      {p.state === "sent" ? <SilenceNote silence={p.silence} mine /> : null}
      {p.state === "sent" && p.way !== "cash" && !theirs ? <Msg tone="danger">{ta("noReceipt")}</Msg> : null}
      {p.way !== "cash" ? (
        <label className="flex items-start gap-sm text-sm text-foreground">
          <input type="checkbox" data-testid="rep-name-matches" className="mt-1 size-5" checked={matches} onChange={(e) => setMatches(e.target.checked)} />
          <span>{p.way === "pos" ? t("nameOnCard", { name: name ?? "—" }) : t("nameOnTransfer", { name: name ?? "—" })}</span>
        </label>
      ) : null}
      {p.way === "pos" ? <ReceiptInput value={receipt} onChange={setReceipt} testId="rep-slip" hint={t("slipHint")} /> : null}
      {p.way === "cash" ? <p className="text-xs text-muted">{t("cashHint")}</p> : null}
      <button type="button" className={btnCls} data-testid="rep-received" disabled={busy || !ready || tx.state.status === "pending"} onClick={() => run(received)}>
        {t("received")}
      </button>
      {p.state === "sent" && p.escrow ? <NotReceived parts={[{ dealId: p.escrow.dealId, partId: 0 }]} /> : null}
      {p.state === "sent" && p.escrow ? <ProblemLink dealId={p.escrow.dealId} partId={0} state={p.escrow.part} /> : null}
      {p.way === "transfer" ? (
        backing ? (
          <div className="flex flex-col gap-sm rounded-md border border-border p-md">
            <p className="text-sm text-foreground">{t("sendBackHow")}</p>
            <input inputMode="numeric" dir="ltr" className={inputCls} data-testid="rep-back-code" value={backCode} maxLength={40} onChange={(e) => setBackCode(e.target.value)} placeholder={t("backCode")} aria-label={t("backCode")} />
            <button
              type="button"
              className={btn2Cls}
              data-testid="rep-sent-back"
              disabled={busy || backCode.trim().length < 3}
              onClick={() => run(sendBack)}
            >
              {t("sentBack")}
            </button>
          </div>
        ) : (
          <button type="button" className={btn2Cls} data-testid="rep-other-name" onClick={() => setBacking(true)}>
            {t("otherName")}
          </button>
        )
      ) : null}
      {tx.state.status === "error" || tx.state.status === "pending" ? <TxStatus state={tx.state} /> : null}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </li>
  );
}

/** A customer's own code: scanned (or typed) at the counter. */
function ScanCustomer() {
  const t = useTranslations("toman.rp");
  const { busy, error, run } = useRun();
  const [scanning, setScanning] = useState(false);
  const [pasted, setPasted] = useState("");
  const claim = (text: string) => run(() => tomanCall("/toman/purchases/claim", { code: text.trim() }));
  return (
    <div className="flex flex-col gap-sm">
      {scanning ? (
        <V1cScanner
          onResult={(x) => {
            setScanning(false);
            void claim(x);
          }}
          onClose={() => setScanning(false)}
        />
      ) : (
        <button type="button" className={btn2Cls} data-testid="rep-scan-customer" onClick={() => setScanning(true)}>
          {t("scanCustomer")}
        </button>
      )}
      <div className="flex gap-sm">
        <input dir="ltr" className={inputCls} data-testid="rep-customer-code" value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={t("customerCode")} aria-label={t("customerCode")} />
        <button type="button" className={btn2Cls} data-testid="rep-customer-code-go" disabled={busy || !pasted.trim()} onClick={() => claim(pasted).then(() => setPasted(""))}>
          {t("go")}
        </button>
      </div>
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

export function RepPurchases() {
  const t = useTranslations("toman.rp");
  const ta = useTranslations("toman.answer");
  const ts = useTranslations("toman.pstate");
  const way = useWay();
  const q = usePurchases(3_000);
  const mine = (q.data?.purchases ?? []).filter((p) => p.role === "representative");
  const asking = mine.filter((p) => p.state === "requested");
  const toReceive = mine.filter((p) => (p.state === "held" || p.state === "sent") && !p.sentBack);
  // Sent back, and the customer marked it paid all the same: it still needs "Not received".
  const backButSent = mine.filter((p) => p.state === "sent" && p.sentBack && p.escrow);
  const rest = mine.filter((p) => !asking.includes(p) && !toReceive.includes(p) && !backButSent.includes(p)).slice(0, 10);
  return (
    <>
      <Card title={t("buyTitle")} hint={t("buyHint")}>
        <div className="flex flex-col gap-md">
          <ScanCustomer />
          {asking.length ? (
            <ul className="divide-y divide-border">
              {asking.map((p) => (
                <HoldRow key={p.id} p={p} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">{t("noBuy")}</p>
          )}
        </div>
      </Card>
      {toReceive.length ? (
        <Card title={t("toReceive")}>
          <ul className="divide-y divide-border">
            {toReceive.map((p) => (
              <ReceiveRow key={p.id} p={p} />
            ))}
          </ul>
        </Card>
      ) : null}
      {backButSent.length ? (
        <Card title={ta("title")}>
          <ul className="divide-y divide-border">
            {backButSent.map((p) => (
              <li key={p.id} className="flex flex-col gap-sm py-md" data-testid="rep-back-but-sent">
                <p className="flex flex-wrap justify-between gap-sm text-sm">
                  <span dir="auto">{customerOf(p, t("customer"))}</span>
                  <Toman value={p.toman} />
                </p>
                <Msg tone="danger">{ta("sentBack")}</Msg>
                <SilenceNote silence={p.silence} mine />
                <NotReceived parts={[{ dealId: p.escrow!.dealId, partId: 0 }]} reason={3} />
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      {rest.length ? (
        <Card title={t("recentBuys")}>
          <ul className="divide-y divide-border">
            {rest.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-sm py-sm text-sm" data-testid="rep-buy-recent" data-state={p.state}>
                <span dir="auto">
                  {customerOf(p, t("customer"))} · {way(p)}
                </span>
                <span>
                  <Toman value={p.toman} /> · {ts(p.state)}
                </span>
                {p.state === "disputed" && p.escrow ? (
                  <span className="flex w-full flex-col">
                    <ProblemLink dealId={p.escrow.dealId} partId={0} state={p.escrow.part} />
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}
