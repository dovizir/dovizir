/**
 * One part of a large order (flows 3 and 4), for each side of it:
 *   PartLine       what every side sees: toman, the way, the day, its state, the receipt
 *   AnswerPart     flow 3, the representative: accept or decline in 30 minutes
 *   PayPart        the payer: the account to pay (only to it), the receipt + tracking number, markSent
 *   ConfirmPart    the confirmer: the customer (flow 3) or the representative (flow 4, name checked)
 */
"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import { tomanEscrowAbi } from "@dovizir/sdk";
import { Msg, TxStatus, btn2Cls, btnCls } from "@/components/v1d-ui";
import { Countdown, ReceiptImage, ReceiptInput, Toman, emptyReceipt, useTomanErrorText, type ReceiptValue } from "@/components/toman/ui";
import { useTx } from "@/lib/v1d/use-v1d";
import { useRampSession } from "@/lib/ramp-auth";
import { tomanCall, type OrderPartView, type OrderView } from "@/lib/toman/api";
import { bankAppRial } from "@/lib/fiat-amount";
import { groupCard, useBankName } from "@/lib/toman/cards";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";
import { ProblemLink } from "@/components/toman/problem-link";
import { BeforeMark, NotReceived, ReleaseNow, SilenceNote, UsuallyAnswers } from "@/components/toman/answer";

export function useOrderRun() {
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["toman"] });
  async function run(f: () => Promise<unknown>) {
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
  return { busy, error, run, refresh };
}

export async function syncOrder(id: string, txHash?: string) {
  return tomanCall<{ order: OrderView }>(`/toman/orders/${encodeURIComponent(id)}/sync`, txHash ? { txHash } : {});
}

/** A part's toman, the only unit here; PayPart adds the rial to type, for a customer only. */
function PartToman({ toman }: { toman: string }) {
  return (
    <span className="font-bold text-foreground">
      <Toman value={toman} />
    </span>
  );
}

/** A deadline: a countdown in its last 3 hours, a day and time before that (a large order runs for days). */
export function Until({ at }: { at: number }) {
  const locale = useLocale();
  const now = Math.floor(Date.now() / 1000);
  if (at - now <= 3 * 3600) return <Countdown until={at} />;
  return <span className="font-semibold">{new Date(at * 1000).toLocaleString(locale, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}</span>;
}

const partState = (p: OrderPartView): "paid" | "returned" | "divided" | "confirmed" | "counted" | "sent" | "disputed" | "waiting" | "declined" =>
  p.outcome ?? (p.silence?.counted ? "counted" : p.state === "confirmed" ? "confirmed" : p.state === "sent" ? "sent" : p.state === "disputed" || p.state === "undecided" ? "disputed" : p.offer === "declined" ? "declined" : "waiting");

/**
 * Who watches the other side's silence on this screen: the payer's side
 * (`other`; in a sale the sarraf too, whose representatives pay), and the
 * sarraf whose own hawala a representative sells (`owner`). The receiver reads
 * it beside its own buttons (ConfirmPart).
 */
const watches = (o: OrderView, p: OrderPartView): "other" | "owner" | null =>
  o.role === "sarraf" ? (o.direction === "sell" ? "other" : p.representative.isSarraf ? null : "owner") : (o.direction === "sell") === (o.role === "representative") ? "other" : null;

export function PartLine({ o, p, children }: { o: OrderView; p: OrderPartView; children?: React.ReactNode }) {
  const t = useTranslations("toman.large");
  const locale = useLocale();
  const bankName = useBankName();
  const st = partState(p);
  const watch = watches(o, p);
  const who = p.representative.isSarraf ? t("theSarraf") : p.representative.handle ? `@${p.representative.handle}` : t(`kind.${p.representative.kind}`);
  const tone = st === "paid" || st === "confirmed" ? "bg-success/10 text-success" : st === "returned" || st === "declined" || st === "disputed" ? "bg-danger/10 text-danger" : "bg-surface-alt text-foreground";
  return (
    <li className="flex flex-col gap-sm py-md" data-testid="order-part" data-idx={p.idx} data-state={st} data-handle={p.representative.handle ?? ""} data-toman={p.toman}>
      <div className="flex flex-wrap items-start justify-between gap-sm text-sm">
        <span className="min-w-0">
          <span className="block font-medium text-foreground">
            {t("partN", { n: p.idx + 1 })} · {t(`method.${p.method}`)}
          </span>
          <span className="block text-xs text-muted" dir="auto">
            {who}
            {p.account ? ` · ${bankName(p.account.bank)}` : ""} · {new Date(p.payOn * 1000).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" })}
          </span>
        </span>
        <PartToman toman={p.toman} />
      </div>
      <span className={`self-start rounded-full px-sm py-xs text-xs ${tone}`}>{t(`partState.${st}`)}</span>
      {p.method === "paya" && (st === "sent" || st === "waiting") ? <p className="text-xs text-muted">{t("payaNote")}</p> : null}
      {p.receipt ? (
        <div className="flex flex-col gap-xs rounded-md bg-surface-alt p-sm" data-testid="order-part-receipt">
          <p className="text-sm">
            <span className="text-muted">{p.receipt.codeLabel}: </span>
            <bdi dir="ltr" className="font-mono font-semibold">
              {p.receipt.code}
            </bdi>
          </p>
          {p.receipt.hasImage ? <ReceiptImage path={`/toman/orders/${encodeURIComponent(o.id)}/parts/${p.idx}/receipt`} alt={t("receiptAlt")} /> : null}
        </div>
      ) : null}
      {children}
      {watch ? <SilenceNote silence={p.silence} mine={false} owner={watch === "owner"} /> : null}
      {watch === "other" && o.escrow ? <ReleaseNow silence={p.silence} parts={[{ dealId: o.escrow.dealId, partId: p.idx }]} onDone={() => syncOrder(o.id)} /> : null}
      {watch === "other" && p.state === "sent" ? <UsuallyAnswers speed={p.usuallyAnswers} /> : null}
      {o.escrow && (o.role === "customer" || o.role === "representative") ? (
        <ProblemLink dealId={o.escrow.dealId} partId={p.idx} state={p.state} counted={p.silence?.counted} of={o.parts.length} />
      ) : null}
    </li>
  );
}

/** Flow 3: the representative accepts or declines its part (30 minutes). */
export function AnswerPart({ o, p }: { o: OrderView; p: OrderPartView }) {
  const t = useTranslations("toman.large");
  const { busy, error, run, refresh } = useOrderRun();
  if (p.offer !== "offered" || o.state !== "funded") return null;
  const answer = (accept: boolean) => run(async () => (await tomanCall(`/toman/orders/${encodeURIComponent(o.id)}/parts/${p.idx}/answer`, { accept }), await refresh()));
  return (
    <div className="flex flex-col gap-sm">
      {p.answerBy ? (
        <p className="text-sm text-muted">
          {t("answerWithin")} <Countdown until={p.answerBy} />
        </p>
      ) : null}
      <div className="flex gap-sm">
        <button type="button" className={`${btnCls} flex-1`} data-testid="part-accept" disabled={busy} onClick={() => answer(true)}>
          {t("accept")}
        </button>
        <button type="button" className={`${btn2Cls} flex-1`} data-testid="part-decline" disabled={busy} onClick={() => answer(false)}>
          {t("decline")}
        </button>
      </div>
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** The payer of a part: where to pay (released only to it), then the receipt and tracking number, then markSent on chain. */
export function PayPart({ o, p }: { o: OrderView; p: OrderPartView }) {
  const t = useTranslations("toman.large");
  const locale = useLocale();
  const session = useRampSession();
  const bankName = useBankName();
  const tx = useTx();
  const { busy, error, run, refresh } = useOrderRun();
  const [r, setR] = useState<ReceiptValue>(emptyReceipt());
  const [copied, setCopied] = useState(false);
  const [named, setNamed] = useState(false);
  const waiting = o.state === "funded" && p.state === "waiting" && !p.outcome;
  const to = useQuery({
    // Not under ["toman"]: a refresh after "I sent it" must not ask again for an account no longer shown.
    queryKey: ["toman-pay-to", o.id, p.idx],
    enabled: waiting,
    retry: false,
    staleTime: Infinity,
    queryFn: () =>
      session.wrap(() =>
        tomanCall<{ method: string; holder: string; card?: string; sheba?: string; bank: string | null; toman: string; rial: string }>(
          `/toman/orders/${encodeURIComponent(o.id)}/parts/${p.idx}/pay-to`,
        ),
      ),
  });
  if (!waiting) return null;
  const number = to.data?.card ?? to.data?.sheba ?? "";
  // Flow 4: the customer pays from the account it named; the representative checks that name in its bank.
  const fromName = o.direction === "buy" && p.from ? `${p.from.holder} ${p.from.ends}` : null;
  async function markSent() {
    if (!r.image || !o.escrow) return;
    const x = await tomanCall<{ receiptHash: Hex; codeHash: Hex; dealId: string; partId: number }>(`/toman/orders/${encodeURIComponent(o.id)}/parts/${p.idx}/receipt`, {
      image: r.image,
      code: r.code.trim(),
      codeLabel: r.label,
    });
    const hash = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "markSent", args: [BigInt(x.dealId), BigInt(x.partId), x.receiptHash, x.codeHash] });
    if (hash) {
      await syncOrder(o.id, hash);
      await refresh();
    }
  }
  // Flow 3: the representative gives way; that part's hawala goes back to the customer at once.
  async function cannotPay() {
    if (!o.escrow) return;
    const hash = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "returnToOwner", args: [BigInt(o.escrow.dealId), BigInt(p.idx)] });
    if (hash) {
      await syncOrder(o.id);
      await refresh();
    }
  }
  return (
    <div className="flex flex-col gap-sm" data-testid="part-pay">
      {o.payBy ? (
        <p className="text-sm text-muted">
          {t("payBy")} <Until at={o.payBy} />
        </p>
      ) : null}
      {to.data ? (
        <div className="flex flex-col gap-sm rounded-md bg-surface-alt p-md">
          <p className="text-xs text-muted">{to.data.card ? t("cardNumber") : t("sheba")}</p>
          <p className={`break-all font-semibold text-foreground ${to.data.card ? "text-lg" : "text-sm"}`}>
            <bdi dir="ltr" className="font-mono" data-testid="part-pay-number">
              {to.data.card ? groupCard(to.data.card) : to.data.sheba}
            </bdi>
          </p>
          {to.data.bank && bankName(to.data.bank) ? <p className="text-xs text-muted">{bankName(to.data.bank)}</p> : null}
          <button
            type="button"
            className={btn2Cls}
            data-testid="part-copy"
            onClick={() => void navigator.clipboard?.writeText(number).then(() => setCopied(true), () => setCopied(false))}
          >
            {copied ? t("copied") : t("copy")}
          </button>
          <p className="text-xs text-muted">{t("holder")}</p>
          <p className="text-base font-semibold text-foreground" dir="auto" data-testid="part-pay-holder">
            {to.data.holder}
          </p>
          <p className="flex flex-wrap justify-between gap-sm text-sm">
            <span className="text-muted">{t("exactly")}</span>
            <PartToman toman={to.data.toman} />
          </p>
          {o.direction === "buy" ? (
            <p className="text-end text-sm font-semibold text-foreground" data-testid="part-pay-bank-amount">
              {t("bankAppRial", { n: bankAppRial(to.data.toman, locale) ?? "—" })}
            </p>
          ) : null}
          <Msg tone="danger">{t("checkName")}</Msg>
        </div>
      ) : to.isError ? (
        <Msg tone="danger">{t("noAccountToShow")}</Msg>
      ) : (
        <p className="text-sm text-muted">…</p>
      )}
      {fromName ? (
        <label className="flex items-start gap-sm text-sm">
          <input type="checkbox" data-testid="part-from-mine" checked={named} onChange={(e) => setNamed(e.target.checked)} />
          <span>{t("fromMine", { name: fromName })}</span>
        </label>
      ) : null}
      <ReceiptInput value={r} onChange={setR} testId="part-receipt" hint={t("receiptHint")} />
      <BeforeMark releases />
      <UsuallyAnswers speed={p.usuallyAnswers} />
      <button
        type="button"
        className={btnCls}
        data-testid="part-mark-sent"
        disabled={busy || !r.image || r.code.trim().length < 3 || (!!fromName && !named) || tx.state.status === "pending"}
        onClick={() => run(markSent)}
      >
        {t("markSent")}
      </button>
      {o.direction === "sell" ? (
        <button type="button" className={btn2Cls} data-testid="part-cannot-pay" disabled={busy || tx.state.status === "pending"} onClick={() => run(cannotPay)}>
          {t("cannotPay")}
        </button>
      ) : null}
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/**
 * The confirmer of a part: flow 3 the customer ("this part reached my account"),
 * flow 4 the representative (checked in its bank, the name is the customer's).
 */
export function ConfirmPart({ o, p }: { o: OrderView; p: OrderPartView }) {
  const t = useTranslations("toman.large");
  const ta = useTranslations("toman.answer");
  const tx = useTx();
  const { busy, error, run, refresh } = useOrderRun();
  const [named, setNamed] = useState(false);
  const flow4 = o.direction === "buy";
  // Silence counted it: "received" adds nothing any more, "not received" still counts.
  if (p.silence?.counted && o.escrow)
    return (
      <div className="flex flex-col gap-sm" data-testid="part-counted">
        <SilenceNote silence={p.silence} mine />
        <NotReceived parts={[{ dealId: o.escrow.dealId, partId: p.idx }]} onDone={() => syncOrder(o.id)} />
      </div>
    );
  if (o.state !== "funded" || p.outcome || p.state === "confirmed" || p.state === "disputed" || p.state === "undecided") return null;
  if (!flow4 && p.state !== "sent") return null;
  async function confirm() {
    if (!o.escrow) return;
    if (flow4) await tomanCall(`/toman/orders/${encodeURIComponent(o.id)}/parts/${p.idx}/received`, { nameMatches: named });
    const hash = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "confirm", args: [BigInt(o.escrow.dealId), BigInt(p.idx)] });
    if (hash) {
      await syncOrder(o.id);
      await refresh();
    }
  }
  return (
    <div className="flex flex-col gap-sm" data-testid="part-confirm">
      <p className="text-sm font-medium text-foreground">{flow4 ? t("checkBank") : t("checkSms")}</p>
      {p.state === "sent" ? <SilenceNote silence={p.silence} mine /> : null}
      {p.state === "sent" && !p.receipt ? <Msg tone="danger">{ta("noReceipt")}</Msg> : null}
      {flow4 ? (
        <>
          {p.from ? (
            <p className="text-sm">
              <span className="text-muted">{t("fromAccount")} </span>
              <bdi dir="auto" className="font-semibold">
                {p.from.holder}
              </bdi>{" "}
              <bdi dir="ltr" className="font-mono text-xs text-muted">
                {p.from.ends}
              </bdi>
            </p>
          ) : null}
          {o.customer?.checkedName ? (
            <p className="text-sm">
              <span className="text-muted">{t("checkedName")} </span>
              <bdi dir="auto" className="font-semibold">
                {o.customer.checkedName.name}
              </bdi>
            </p>
          ) : null}
          <label className="flex items-start gap-sm text-sm">
            <input type="checkbox" data-testid="part-name-matches" checked={named} onChange={(e) => setNamed(e.target.checked)} />
            <span>{t("nameMatches")}</span>
          </label>
        </>
      ) : null}
      <button type="button" className={btnCls} data-testid="part-confirm-go" disabled={busy || (flow4 && !named) || tx.state.status === "pending"} onClick={() => run(confirm)}>
        {flow4 ? t("inMyAccount") : t("received")}
      </button>
      {p.state === "sent" && o.escrow ? (
        <>
          <NotReceived parts={[{ dealId: o.escrow.dealId, partId: p.idx }]} onDone={() => syncOrder(o.id)} />
          <p className="text-xs text-muted">{t("notYet")}</p>
        </>
      ) : null}
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** A representative's (or the sarraf's own) actions on its part. */
export function MyPartActions({ o, p }: { o: OrderView; p: OrderPartView }) {
  if (o.direction === "sell") return p.offer === "offered" ? <AnswerPart o={o} p={p} /> : p.offer === "accepted" ? <PayPart o={o} p={p} /> : null;
  return <ConfirmPart o={o} p={p} />;
}
