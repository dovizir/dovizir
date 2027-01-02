"use client";

import { plainError } from "@/lib/embedded/sponsor-message";
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { FiatAmount } from "@/components/fiat-amount";
import { fiatUnit } from "@/lib/fiat-amount";
import { useRef, useState } from "react";
import { HelpLink } from "@/components/help/help-link";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { useRampAuth, useRampSession } from "@/lib/ramp-auth";
import { formatIou, type Hex } from "@dovizir/sdk";
import { Age, PayBy, useNowSec } from "@/routes/consumer/orders/shared";
import { useIssue } from "@/lib/hooks";
import { useSarrafState } from "@/components/v1d-ledger";
import {
  fileToBase64,
  ramp,
  type FirmQuoteRecord,
  type OrderRecord,
} from "@/lib/ramp";
import { formatUsdt, redeemQuote } from "@/lib/v1d/desk-math";
import { useRedeemBps, useRedeemPct } from "@/components/desk/issuance-fee";

/** Sarraf desk: pending on/off-ramp orders → review receipt → confirm/issue. */
export default function DeskOrdersPage() {
  const t = useTranslations("deskRamp.orders");
  const { address } = useAccount();
  const session = useRampSession();

  const orders = useQuery({
    queryKey: ["ramp", "orders", address],
    enabled: !!address,
    refetchInterval: 4000,
    queryFn: () => session.wrap(() => ramp.listOrders({ sarraf: address! })),
  });

  const list = orders.data?.orders ?? [];

  return (
    <div className="flex max-w-[48rem] flex-col gap-xl">
      <header>
        <div className="flex items-center justify-between gap-md">
          <h1 className="font-heading text-lg font-semibold text-foreground">{t("title")}</h1>
          <HelpLink audience="desk" article="remote" />
        </div>
        <p className="mt-xs text-sm text-muted">{t("subtitle")}</p>
      </header>

      {list.length === 0 ? (
        <p className="rounded-md bg-surface p-lg text-sm text-muted">{t("empty")}</p>
      ) : (
        <ul className="flex flex-col gap-md">
          {list.map((o) => (
            <OrderRow key={o.id} order={o} onChange={() => orders.refetch()} />
          ))}
        </ul>
      )}
    </div>
  );
}

function OrderRow({ order, onChange }: { order: OrderRecord; onChange: () => void }) {
  const t = useTranslations("deskRamp.orders");
  const tStatus = useTranslations("ramp.status");
  const tDir = useTranslations("ramp.direction");
  const tCommon = useTranslations("common");
  const tg = useTranslations("v1g2");
  const redeemBps = useRedeemBps();
  const feePct = useRedeemPct();
  const tg3 = useTranslations("v1g3");
  const locale = useLocale();
  const { address } = useAccount();
  const { issue, sent } = useIssue(order.id);
  const tv = useTranslations("v1d");
  const held = useSarrafState().data?.held;
  // Once it is sent, what is left at the desk no longer matters.
  const short = !sent && held !== undefined && BigInt(order.usdtAmount) > held;
  const blocked = useRecipientBlocked(order.direction === "on-ramp" ? (order.customer as Hex) : null, BigInt(order.usdtAmount)) && !sent;
  const sign = useRampAuth();
  const now = useNowSec();
  const session = useRampSession();
  const unit = tCommon("unit");

  const detail = useQuery<{ order: OrderRecord; quote?: FirmQuoteRecord }>({
    queryKey: ["ramp", "order", order.id],
    refetchInterval: 4000,
    queryFn: () => session.wrap(() => ramp.getOrder(order.id)),
  });
  const o = detail.data?.order ?? order;

  const [bank, setBank] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function shareBank() {
    if (!address || !bank) return;
    setError(null);
    try {
      setBusy(true);
      await ramp.setBank(o.id, { as: address, sarrafBank: bank, auth: await sign.bank(o.id, { sarrafBank: bank }) });
      onChange();
      await detail.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function confirmIssue() {
    if (!address) return;
    setError(null);
    try {
      setBusy(true);
      // Sends the desk's held hawala to the customer, or goes on with what was sent for this order.
      const txHash = await issue(o.customer as Hex, BigInt(o.usdtAmount));
      // The sync loop links the Issued event → SETTLED; this call records intent.
      await ramp.confirmOrder(o.id, { as: address, txHash, auth: await sign.confirm(o.id, txHash) });
      onChange();
      await detail.refetch();
    } catch (e) {
      setError(plainError(e));
    } finally {
      setBusy(false);
    }
  }

  async function uploadPayout(file: File) {
    if (!address) return;
    setError(null);
    try {
      setBusy(true);
      const dataBase64 = await fileToBase64(file);
      await ramp.uploadReceipt(o.id, { as: address, mime: file.type, dataBase64, auth: await sign.receipt(o.id, dataBase64) });
      onChange();
      await detail.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function reject() {
    if (!address) return;
    try {
      setBusy(true);
      await ramp.rejectOrder(o.id, address, await sign.reject(o.id));
      onChange();
      await detail.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const receiptHref = o.receiptId && address ? "#" : undefined;
  const terminal = o.status === "SETTLED" || o.status === "REJECTED";

  return (
    <li className="rounded-lg bg-surface p-lg shadow-card">
      <div className="mb-md flex flex-wrap items-center justify-between gap-sm">
        <span dir="ltr" className="font-mono text-xs text-muted">
          {t("customer")}: {o.customer.slice(0, 10)}…
        </span>
        <div className="flex items-center gap-sm">
          <span className="rounded-pill bg-surface-alt px-md py-[2px] text-xs font-medium text-foreground">
            {o.direction === "on-ramp" ? tDir("onRamp") : tDir("offRamp")} · {fiatUnit(o.fiat, locale)}
          </span>
          <span
            className={`rounded-pill px-md py-[2px] text-xs font-semibold ${
              o.status === "SETTLED"
                ? "bg-success/15 text-success"
                : o.status === "REJECTED"
                  ? "bg-danger/15 text-danger"
                  : "bg-primary/10 text-primary"
            }`}
          >
            {tStatus(o.status)}
          </span>
        </div>
      </div>

      <div className="mb-sm flex justify-between gap-sm text-xs text-muted">
        <Age at={o.createdAt} now={now} />
        <PayBy order={o} now={now} />
      </div>

      <div className="grid grid-cols-2 gap-md text-sm">
        <div>
          <span className="text-muted">{t("amount")}: </span>
          <span dir="ltr" className="font-bold text-foreground">
            {formatIou(BigInt(o.usdtAmount))} {unit}
          </span>
        </div>
        <div>
          <span className="text-muted">{t("fiat")}: </span>
          <span className="font-bold text-foreground">
            <FiatAmount value={o.fiatAmount} fiat={o.fiat} />
          </span>
        </div>
        {o.payMethod && (
          <div data-testid="order-pay-method">
            <span className="text-muted">{tg3("payMethod")}: </span>
            <span className="font-bold text-foreground">{tg3(o.payMethod === "card" ? "payCard" : "payTransfer")}</span>
          </div>
        )}
      </div>

      {/* cash-out: what redeeming this hawala costs the desk */}
      {o.direction === "off-ramp" && (() => {
        const q = redeemQuote(BigInt(o.usdtAmount), redeemBps);
        return (
          <div className="mt-sm grid grid-cols-2 gap-md rounded-md bg-surface-alt p-md text-xs" data-testid="order-fee">
            <div>
              <span className="text-muted">{tg("orderFee", { fee: feePct })}: </span>
              <span dir="ltr" className="font-medium text-foreground">{formatUsdt(q.fee)} USDT</span>
            </div>
            <div>
              <span className="text-muted">{tg("orderNet")}: </span>
              <span dir="ltr" className="font-bold text-foreground">{formatUsdt(q.net)} USDT</span>
            </div>
          </div>
        );
      })()}

      {/* receipt evidence */}
      <div className="mt-md rounded-md bg-surface-alt p-md text-xs">
        <span className="font-medium text-muted">{t("receipt")}: </span>
        {receiptHref ? (
          <a
            href={receiptHref}
            onClick={(e) => { e.preventDefault(); sign.openReceipt(o.id, o.receiptId!).catch((err) => setError((err as Error).message)); }}
            className="font-medium text-primary underline"
          >
            {t("viewReceipt")}
          </a>
        ) : (
          <span className="text-muted">{t("noReceipt")}</span>
        )}
      </div>

      {o.direction === "off-ramp" && o.customerBank && (
        <div className="mt-sm rounded-md bg-surface-alt p-md text-xs">
          <span className="font-medium text-muted">{t("customerBank")}: </span>
          <span dir="ltr" className="text-foreground">
            {o.customerBank}
          </span>
        </div>
      )}

      {/* actions per state */}
      {!terminal && (
        <div className="mt-md flex flex-col gap-md">
          {/* on-ramp: share bank details while awaiting the customer's receipt */}
          {o.direction === "on-ramp" && o.status === "QUOTED" && (
            <div className="flex flex-wrap items-end gap-sm">
              <label className="flex-1">
                <span className="mb-xs block text-xs font-medium text-muted">{t("setBank")}</span>
                <input
                  dir="ltr"
                  value={bank}
                  placeholder={t("bankPlaceholder")}
                  onChange={(e) => setBank(e.target.value)}
                  className="w-full rounded-md border border-border bg-surface-alt px-md py-sm text-sm text-foreground outline-none focus:border-focus"
                />
              </label>
              <button
                type="button"
                disabled={busy || !bank}
                onClick={shareBank}
                className="rounded-pill border border-primary px-lg py-sm text-sm font-bold text-primary disabled:opacity-50"
              >
                {t("saveBank")}
              </button>
            </div>
          )}

          {o.direction === "on-ramp" && o.status === "QUOTED" && (
            <p className="text-xs text-muted">{t("waitingReceipt")}</p>
          )}

          {/* on-ramp: confirm + issue on-chain */}
          {o.direction === "on-ramp" && o.status === "FIAT_CLAIMED" && (
            <>
              <p className="text-xs text-warning-ink">{t(sent ? "sentFinish" : "verifyManual")}</p>
              {short ? (
                <p className="text-xs text-danger" data-testid="order-short">
                  {tv("counterShort", { held: `\u2066${formatUsdt(held)} USDT\u2069`, amount: `\u2066${formatUsdt(BigInt(o.usdtAmount) - held)} USDT\u2069` })}
                </p>
              ) : null}
              {blocked && <RecipientBlockedNote />}
              <button
                type="button"
                disabled={busy || short || blocked}
                onClick={confirmIssue}
                className="rounded-pill bg-primary px-xl py-sm text-sm font-bold text-primary-foreground disabled:opacity-50"
              >
                {busy ? t("issuing") : t(sent ? "finishConfirm" : "confirmIssue")}
              </button>
            </>
          )}

          {/* off-ramp: wait for IOU, then upload the payout receipt */}
          {o.direction === "off-ramp" && o.status === "QUOTED" && (
            <p className="text-xs text-muted">{t("waitingIou", { unit })}</p>
          )}
          {o.direction === "off-ramp" && o.status === "IOU_SENT" && (
            <>
              <p className="text-xs text-warning-ink">{t("verifyManual")}</p>
              <input
                ref={fileInput}
                type="file"
                accept="image/*,application/pdf"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void uploadPayout(f);
                }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => fileInput.current?.click()}
                className="rounded-pill bg-primary px-xl py-sm text-sm font-bold text-primary-foreground disabled:opacity-50"
              >
                {t("confirmPayOut")}
              </button>
            </>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={reject}
            className="self-start text-xs font-medium text-danger disabled:opacity-50"
          >
            {t("reject")}
          </button>
        </div>
      )}

      {error && <p className="mt-sm text-sm text-danger">{error}</p>}
    </li>
  );
}
