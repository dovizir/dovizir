/**
 * /shop-cash-in/:id, for the shop and for the customer. The one rule of the
 * copy: cash goes to the SHOP, and nothing is "credited" until the transfer
 * has been seen on-chain (status COMPLETED).
 */
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, useWriteContract } from "wagmi";
import { iouTokenAbi } from "@dovizir/sdk";
import { HelpLink } from "@/components/help/help-link";
import { QrCode } from "@/components/notes/qr-code";
import { Card, Msg, btn2Cls, btnCls } from "@/components/v1d-ui";
import { useAddresses } from "@/lib/hooks/use-addresses";
import { useIouBalance } from "@/lib/hooks/use-iou-balance";
import { useMe } from "@/lib/directory";
import { useCashInApi, ACTIVE_STATUSES, type CashInOrder, type DisputeReason } from "@/lib/cashin/api";
import { cashInLink } from "@/lib/cashin/link";
import { Amounts, StatusChip, Usdt, useCashInErrorText } from "@/lib/cashin/ui";
import { FiatAmount } from "@/components/fiat-amount";

const sentKey = (id: string) => `dovizir.cashin.sent.${id}`;
const readSent = (id: string) => localStorage.getItem(sentKey(id)) === "1";

/** The shop sends the hawala: an ordinary sponsored transfer of exactly the order's amount. */
function SendHawala({ o, onSent }: { o: CashInOrder; onSent: () => void }) {
  const t = useTranslations("cashin");
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const { byTranche } = useIouBalance();
  const { writeContractAsync } = useWriteContract();
  const [sent, setSent] = useState(() => readSent(o.id));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const amount = BigInt(o.amount);
  const blocked = useRecipientBlocked(o.customer as `0x${string}` | undefined, amount);
  // The shop's sarraf's hawala first, else any one tranche that covers it.
  const tranche =
    byTranche.find((x) => x.sarraf.toLowerCase() === o.sarraf && x.balance >= amount) ??
    byTranche.find((x) => x.balance >= amount);

  async function send() {
    if (!address || !tranche || !o.customer) return;
    setBusy(true);
    setFailed(false);
    // Marked before sending, so a reload mid-way does not invite a second send.
    localStorage.setItem(sentKey(o.id), "1");
    try {
      await writeContractAsync({
        address: addresses.iouToken,
        abi: iouTokenAbi,
        functionName: "safeTransferFrom",
        args: [address, o.customer as `0x${string}`, tranche.id, amount, "0x"],
      });
      setSent(true);
      onSent();
    } catch {
      localStorage.removeItem(sentKey(o.id));
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  if (sent)
    return (
      <div className="flex flex-col gap-sm">
        <Msg>{t("shop.sentWaiting")}</Msg>
        <button
          type="button"
          className={btn2Cls}
          onClick={() => {
            if (!window.confirm(t("shop.sendAgainWarn"))) return;
            localStorage.removeItem(sentKey(o.id));
            setSent(false);
          }}
        >
          {t("shop.sendAgain")}
        </button>
      </div>
    );
  return (
    <div className="flex flex-col gap-sm">
      {!tranche ? <Msg tone="danger">{t("shop.noBalance")}</Msg> : null}
      {blocked && <RecipientBlockedNote />}
      <button type="button" className={btnCls} disabled={!tranche || busy || blocked} onClick={send} data-testid="cashin-send">
        {busy ? t("working") : t("shop.send")}
      </button>
      {failed ? <Msg tone="danger">{t("shop.sendFailed")}</Msg> : null}
    </div>
  );
}

export default function ShopCashInOrderPage() {
  const t = useTranslations("cashin");
  const errorText = useCashInErrorText();
  const locale = useLocale();
  const { id = "" } = useParams();
  const { address } = useAccount();
  const { handle } = useMe();
  const api = useCashInApi();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const q = useQuery({
    queryKey: ["cashin-order", id, address],
    enabled: !!address && !!id,
    retry: 0,
    refetchInterval: (s) =>
      s.state.status === "error" ? false : s.state.data && ACTIVE_STATUSES.includes(s.state.data.status) ? 3_000 : 20_000,
    queryFn: () => api.order(id),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["cashin-order", id] });

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(errorText(e));
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  if (!address) return <Msg>{t("connectFirst")}</Msg>;
  const back = (
    <Link to="/shop-cash-in" className="tap-link text-sm font-medium text-primary">
      <span aria-hidden className="inline-block rtl:-scale-x-100">←</span> {t("title")}
    </Link>
  );
  const o = q.data;
  if (!o)
    return (
      <div className="flex flex-col gap-lg">
        {back}
        {q.isError ? <Msg tone="danger">{errorText(q.error)}</Msg> : <Msg>{t("loading")}</Msg>}
        {q.isError ? (
          <button type="button" className={btn2Cls} onClick={() => q.refetch()}>
            {t("retry")}
          </button>
        ) : null}
      </div>
    );

  const me = address.toLowerCase();
  const isShop = me === o.shop;
  const confirmed = o.confirmedAt !== null;
  const lateDispute = !isShop && confirmed && o.resolvedAt === null && (o.status === "CANCELLED" || o.status === "EXPIRED");

  const button = (label: string, action: () => Promise<unknown>, testid: string, primary = false) => (
    <button type="button" className={primary ? btnCls : btn2Cls} disabled={busy} onClick={() => run(action)} data-testid={testid}>
      {busy ? t("working") : label}
    </button>
  );
  const disputeButton = (reason: DisputeReason, label: string) => button(label, () => api.dispute(o, reason), `cashin-dispute-${reason}`);
  const code = o.matchCode ? (
    <p className="flex flex-wrap items-baseline justify-between gap-sm rounded-md bg-surface-alt p-md text-sm">
      <span className="text-muted">{t("code")}</span>
      <span dir="ltr" className="font-mono text-2xl font-bold tracking-widest text-foreground" data-testid="cashin-code">
        {o.matchCode}
      </span>
    </p>
  ) : null;

  return (
    <div className="flex flex-col gap-lg">
      {back}
      <Card title={isShop ? t("shop.orderTitle") : t("customer.orderTitle")} help={<HelpLink audience="customer" article="shopCashIn" />}>
        <div className="flex flex-col gap-md" data-testid="cashin-order" data-status={o.status}>
          <div className="flex flex-wrap items-center justify-between gap-sm">
            <StatusChip status={o.status} />
            <span className="text-xs text-muted">
              {isShop ? t("customerLabel") : t("shopLabel")}{" "}
              <span dir="auto" className={(isShop ? o.customerHandle : o.shopHandle) ? "font-mono" : undefined}>
                {isShop
                  ? o.customer ? (o.customerHandle ? `@${o.customerHandle}` : t("aMember")) : "—"
                  : o.shopHandle ? `@${o.shopHandle}` : t("aMember")}
              </span>
            </span>
          </div>
          <Amounts o={o} shop={isShop} />
          {o.status === "PENDING" || o.status === "CONFIRMED" ? (
            <p className="text-xs text-muted" data-testid="cashin-until">
              {t("validUntil", { time: new Date(o.expiresAt * 1000).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) })}
            </p>
          ) : null}

          {isShop ? (
            <>
              {o.status === "PENDING" && !o.customer ? (
                <div className="flex flex-col items-center gap-sm text-center">
                  <p className="text-sm text-foreground">{t("shop.askScan")}</p>
                  <QrCode value={cashInLink(o.id)} size={220} />
                </div>
              ) : null}
              {o.status === "PENDING" && o.customer ? <Msg>{t("shop.waitConfirm")}</Msg> : null}
              {o.status === "CONFIRMED" ? (
                <>
                  <Msg>
                    {t("shop.takeCash")} <strong><FiatAmount value={o.fiatAmount} fiat={o.fiat} /></strong>
                  </Msg>
                  {code}
                  {button(t("shop.gotCash"), () => api.cashReceived(o), "cashin-received", true)}
                </>
              ) : null}
              {o.status === "CASH_RECEIVED" ? (
                <>
                  <Msg>{t("shop.nowSend")}</Msg>
                  <SendHawala o={o} onSent={refresh} />
                </>
              ) : null}
              {o.status === "DISPUTED" ? (
                <>
                  <Msg tone="danger">{t("shop.disputed")}</Msg>
                  {o.cashAt !== null ? <SendHawala o={o} onSent={refresh} /> : null}
                </>
              ) : null}
              {o.status === "COMPLETED" ? <Msg tone="success">{t("shop.done")}</Msg> : null}
              {o.status === "PENDING" || o.status === "CONFIRMED" ? button(t("cancel"), () => api.cancel(o), "cashin-cancel") : null}
              {o.status === "CONFIRMED" || o.status === "CASH_RECEIVED" ? disputeButton("other", t("askSarraf")) : null}
            </>
          ) : (
            <>
              {o.status === "PENDING" ? (
                <>
                  <Msg>{t("honest")}</Msg>
                  {button(t("customer.confirm"), () => api.confirm(o), "cashin-confirm", true)}
                  {o.customer ? button(t("cancel"), () => api.cancel(o), "cashin-cancel") : null}
                  {handle ? <p className="text-center text-xs text-muted" dir="ltr">@{handle}</p> : null}
                </>
              ) : null}
              {o.status === "CONFIRMED" ? (
                <>
                  <Msg>
                    {t("customer.payShop")} <strong><FiatAmount value={o.fiatAmount} fiat={o.fiat} /></strong>
                  </Msg>
                  {code}
                  <Msg>{t("honest")}</Msg>
                  {button(t("cancel"), () => api.cancel(o), "cashin-cancel")}
                  {disputeButton("not-sent", t("customer.paidNotRecorded"))}
                </>
              ) : null}
              {o.status === "CASH_RECEIVED" ? (
                <>
                  <Msg tone="danger">{t("customer.notArrived")}</Msg>
                  {code}
                  {disputeButton("not-sent", t("askSarraf"))}
                </>
              ) : null}
              {o.status === "COMPLETED" ? (
                <p className="rounded-md bg-success/10 p-md text-sm text-success" data-testid="cashin-arrived">
                  {t("customer.arrived")} <strong><Usdt value={o.amount} /></strong>
                </p>
              ) : null}
              {o.status === "DISPUTED" ? <Msg tone="danger">{t("customer.disputed")}</Msg> : null}
              {o.status === "CANCELLED" || o.status === "EXPIRED" ? <Msg>{t("customer.closed")}</Msg> : null}
              {lateDispute ? disputeButton("not-sent", t("customer.paidAnyway")) : null}
            </>
          )}
          {error ? <Msg tone="danger">{error}</Msg> : null}
        </div>
      </Card>
    </div>
  );
}
