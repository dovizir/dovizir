/**
 * One online order, for its buyer, its shop, the sarraf who judges it or the
 * maintainer. Buttons follow the contract's rules; the contract enforces them.
 */
"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { parseIou, SHOP_WINDOWS, shopDueAt } from "@dovizir/sdk";
import { Card, Field, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { useShopNote, useShopTx, type ShopOrderRow } from "@/lib/shop/api";
import { Amount, Handle, ShopTxStatus, useWhen } from "./ui";

/** `worded` actions put the hash of the text box on chain. */
type Act = { fn: string; label: string; primary?: boolean; worded?: boolean; amount?: boolean; hint?: string };

export function OrderView({ order: o, now }: { order: ShopOrderRow; now: number }) {
  const t = useTranslations("shopping");
  const when = useWhen();
  const tx = useShopTx();
  const note = useShopNote();
  const [text, setText] = useState("");
  const [part, setPart] = useState("");
  const [failed, setFailed] = useState(false);

  const s = o.status;
  const open = s !== "closed";
  const due = shopDueAt(s, o.since, o.shipDays);
  const within = (seconds: number) => now < o.since + seconds;
  const amount = BigInt(o.amount);
  const offer = (() => {
    try {
      return part ? parseIou(part) : 0n;
    } catch {
      return -1n;
    }
  })();

  const acts: Act[] = [];
  const add = (a: Act) => acts.push(a);
  if (open && o.role === "buyer") {
    if (s === "paid") add({ fn: "cancel", label: t("actCancel") });
    if (s === "answered") add({ fn: "acceptAnswer", label: t("actAcceptOffer"), primary: true });
    if (s === "shipped" || (s === "delivered" && within(SHOP_WINDOWS.release)))
      add({ fn: "reportProblem", label: t("actReport"), worded: true });
    if ((s === "answered" && within(SHOP_WINDOWS.reply)) || (s === "problem" && !within(SHOP_WINDOWS.answer)))
      add({ fn: "dispute", label: t("actDispute"), worded: true });
    if (s !== "paid") add({ fn: "confirm", label: t("actConfirm"), primary: s === "shipped" || s === "delivered", hint: t("actConfirmHint") });
  }
  if (open && o.role === "shop") {
    if (s === "paid" && within(SHOP_WINDOWS.accept)) add({ fn: "accept", label: t("actAccept"), primary: true });
    if (s === "accepted") add({ fn: "ship", label: t("actShip"), primary: true, worded: true });
    if (s === "shipped") add({ fn: "delivered", label: t("actDelivered"), primary: true });
    if (s === "problem" && within(SHOP_WINDOWS.answer))
      add({ fn: "answer", label: offer > 0n ? t("actOffer") : t("actReject"), worded: true, amount: true });
    add({ fn: "refund", label: s === "paid" ? t("actDecline") : t("actRefund") });
  }
  if (open && (o.role === "buyer" || o.role === "shop")) {
    if (s === "decided" && within(SHOP_WINDOWS.appeal)) add({ fn: "appeal", label: t("actAppeal"), worded: true });
    if (s === "disputed" || s === "appealed") add({ fn: "addEvidence", label: t("actEvidence"), worded: true });
  }
  const judging =
    (o.role === "sarraf" && s === "disputed" && o.sarrafCanJudge && within(SHOP_WINDOWS.sarraf)) ||
    (o.role === "maintainer" && (s === "appealed" || (s === "disputed" && (!o.sarrafCanJudge || !within(SHOP_WINDOWS.sarraf)))));
  if (judging) add({ fn: "decide", label: t("actDecide"), primary: true, worded: true, amount: true });
  if (due !== 0 && now >= due) add({ fn: "settle", label: t("actSettle"), primary: true });

  const needsAmount = acts.some((a) => a.amount);
  const badAmount = offer < 0n || (judging ? offer > amount : offer >= amount);
  const needsText = acts.some((a) => a.worded);
  const busy = tx.state.status === "pending";

  async function send(a: Act) {
    setFailed(false);
    const args: unknown[] = [BigInt(o.id)];
    if (a.amount) args.push(offer);
    if (a.worded) {
      try {
        args.push(await note(text));
      } catch {
        setFailed(true);
        return;
      }
    }
    if (await tx.act(a.fn, args)) {
      setText("");
      setPart("");
    }
  }

  return (
    <div className="flex flex-col gap-lg" data-testid="shop-order" data-status={s}>
      <Card>
        <div className="flex flex-wrap items-baseline justify-between gap-sm">
          <h2 className="text-lg font-semibold text-foreground">{t("orderNo", { id: o.id })}</h2>
          <span className="text-lg font-bold text-foreground">
            <Amount value={o.amount} />
          </span>
        </div>
        <p className="mt-xs text-sm font-medium text-primary">{t(`status.${s}`)}</p>
        <p className="mt-sm text-sm text-muted">
          {t("shopLabel")}: <Handle handle={o.shopHandle} /> · {t("buyerLabel")}: <Handle handle={o.buyerHandle} />
        </p>
        {o.details ? (
          <p dir="auto" className="mt-sm whitespace-pre-wrap break-words text-sm text-foreground">
            {o.details}
          </p>
        ) : null}
        {open ? (
          <p className="mt-md rounded-md bg-surface-alt p-md text-sm text-muted">
            {t(`next.${s}`, { days: o.shipDays })} {due ? t("deadline", { when: when(due) }) : null}
          </p>
        ) : (
          <p className="mt-md rounded-md bg-surface-alt p-md text-sm text-muted">
            {t("closedToBuyer")}: <Amount value={o.toBuyer} /> · {t("closedToShop")}: <Amount value={amount - BigInt(o.toBuyer)} />
          </p>
        )}
        {s === "answered" || s === "decided" || s === "appealed" ? (
          <p className="mt-sm text-sm font-medium text-foreground">
            {s === "answered" ? t("offered") : t("ruled")}: <Amount value={o.toBuyer} />
          </p>
        ) : null}
      </Card>

      {acts.length ? (
        <Card>
          <div className="flex flex-col gap-md">
            {needsAmount ? (
              <Field label={t(judging ? "partRuling" : "partOffer")}>
                <input inputMode="decimal" data-testid="shop-part" className={inputCls} value={part} onChange={(e) => setPart(e.target.value)} />
              </Field>
            ) : null}
            {needsText ? (
              <>
                <Field label={t(s === "accepted" ? "trackingText" : judging ? "reasonText" : "evidenceText")}>
                  <textarea rows={3} maxLength={2000} data-testid="shop-text" className={inputCls} value={text} onChange={(e) => setText(e.target.value)} />
                </Field>
                <p className="text-xs text-muted">{t("privateText")}</p>
              </>
            ) : null}
            {acts.map((a) => (
              <div key={a.fn} className="flex flex-col gap-xs">
                <button
                  type="button"
                  data-testid={`shop-${a.fn}`}
                  disabled={busy || (!!a.amount && (badAmount || (a.fn === "decide" && part === "")))}
                  onClick={() => send(a)}
                  className={a.primary ? btnCls : btn2Cls}
                >
                  {a.label}
                </button>
                {a.hint ? <p className="text-xs text-muted">{a.hint}</p> : null}
              </div>
            ))}
            <ShopTxStatus state={tx.state} />
            {failed ? <p className="text-sm text-danger">{t("errGeneric")}</p> : null}
          </div>
        </Card>
      ) : (
        <ShopTxStatus state={tx.state} />
      )}

      <OrderHistory order={o} />
    </div>
  );
}

/** What each side did and wrote, oldest first. */
export function OrderHistory({ order: o }: { order: ShopOrderRow }) {
  const t = useTranslations("shopping");
  const when = useWhen();
  return (
    <Card title={t("history")}>
      <ul className="flex flex-col gap-md">
        {o.steps.map((step, i) => (
          <li key={i} className="text-sm">
            <p className="text-foreground">{t(`status.${step.status}`)}</p>
            <p className="text-xs text-muted">
              {when(step.at)}
              {step.by ? <> · {t(`by.${step.by}`)}</> : null}
            </p>
            {step.text && i > 0 ? (
              <p dir="auto" className="mt-xs whitespace-pre-wrap break-words text-muted">
                {step.text}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}
