"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { QrCode } from "@/components/notes/qr-code";
import { Card, Row, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { useSarrafState } from "@/components/v1d-ledger";
import { useMe } from "@/lib/directory";
import { sarrafSlug } from "@dovizir/sdk";
import { buildPayLink } from "@/lib/v1c/pay-link";
import { privateGet } from "@/lib/indexer";
import type { ActivityParty } from "@/lib/hooks/use-activity";
import { OtherSide } from "@/components/desk/ledger-activity";
import { useRampSession } from "@/lib/ramp-auth";
import { CheckCode } from "@/components/check-code";
import { iouAbi, poolAbi, trancheIdOf } from "@/lib/v1d/abi";
import { formatUsdt, hasCap, headroomAfterRedeem, parseUsdt, redeemLockedUntil, redeemQuote } from "@/lib/v1d/desk-math";
import { useTx, useV1 } from "@/lib/v1d/use-v1d";
import { useRedeemBps, useRedeemPct } from "@/components/desk/issuance-fee";

type HistoryRow = { ref: string; blockTime: number; direction: "in" | "out"; counterparty?: string; party: ActivityParty; amount: string };

/** The desk's own pay code: the customer scans it (or types the @handle) and pays the desk. */
export function DeskPayCode() {
  const t = useTranslations("v1g2");
  const tc = useTranslations("v1c");
  const { address } = useAccount();
  const { handle } = useMe();
  if (!address) return null;
  const to = handle ? `@${handle}` : sarrafSlug(address);
  return (
    <Card title={t("payDeskTitle")} hint={t("payDeskHint")}>
      <div className="flex flex-col items-center gap-sm text-center" data-testid="desk-pay-code">
        <QrCode value={buildPayLink({ to })} size={208} />
        {handle ? (
          <p className="text-lg font-bold text-primary" dir="ltr" data-testid="desk-handle">@{handle}</p>
        ) : (
          <p className="text-xs text-muted">{t("noHandle")}</p>
        )}
        {/* The customer's confirmation shows this number: they compare the two. */}
        <p className="text-sm text-foreground">
          <span className="block text-xs text-muted">{tc("yourCheckCode")}</span>
          <CheckCode address={address} testid="desk-check-code" />
        </p>
        <p className="break-all font-mono text-xs text-muted" dir="ltr">{address}</p>
      </div>
    </Card>
  );
}

/**
 * Desk redeem (optional): hawala of the desk's OWN tranche that it holds —
 * deposited or paid back by customers — is redeemed through
 * ReservePool.redeem(desk, amount). The pool burns it straight from the desk's
 * balance (no approval needed), sends the redeem fee (rounded down) to the CostTreasury
 * and pays the desk the rest in USDT. The only way USDT comes back. Locked for
 * 24h after the desk's last deposit.
 */
export function CounterCashOut() {
  const t = useTranslations("v1g2");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const tx = useTx();
  const s = useSarrafState().data;
  const [amt, setAmt] = useState("");
  const locale = useLocale();
  const bps = useRedeemBps();
  const feePct = useRedeemPct();

  const onHand = useQuery({
    queryKey: ["v1g2-onhand", address],
    enabled: !!address && !!pc,
    refetchInterval: 5_000,
    queryFn: () =>
      pc!.readContract({ address: a.iouToken, abi: iouAbi, functionName: "balanceOf", args: [address!, trancheIdOf(address!)] }),
  });

  const session = useRampSession();
  const incoming = useQuery({
    queryKey: ["v1g2-incoming", address],
    enabled: !!address,
    refetchInterval: 10_000,
    retry: 0,
    queryFn: async () => {
      const j = await session.wrap(() => privateGet<{ history: HistoryRow[] }>(`/member/${address}`));
      // A mint (from zero) is the desk's own deposit, not a payment.
      return j.history.filter((h) => h.direction === "in" && h.party.kind !== "protocol").reverse().slice(0, 5);
    },
  });

  if (!address) return null;
  const held = onHand.data ?? 0n;
  const amount = parseUsdt(amt);
  const q = redeemQuote(amount, bps);
  const over = amount > held;
  const lockedUntil = s ? redeemLockedUntil(s.lastDepositAt, s.now) : 0;

  function change(to: string) {
    if (tx.state.unknown) tx.reset();
    setAmt(to);
  }

  async function redeem() {
    const h = await tx.send({ address: a.reservePool, abi: poolAbi, functionName: "redeem", args: [address!, amount] });
    if (!h) return;
    setAmt("");
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["v1g2-onhand"] }),
      qc.invalidateQueries({ queryKey: ["v1d-sarraf"] }),
      qc.invalidateQueries({ queryKey: ["v1g2-activity"] }),
    ]);
  }

  return (
    <Card title={t("redeemTitle")} hint={t("redeemHint", { fee: feePct })}>
      <div data-testid="desk-redeem">
        <Row label={t("onHand")} value={<span data-testid="desk-onhand">{formatUsdt(held)} USDT</span>} />

        <div className="mt-sm">
          <p className="mb-xs text-xs font-medium text-muted">{t("recentIn")}</p>
          {incoming.isError ? (
            <p className="text-xs text-muted">{t("indexerDown")}</p>
          ) : incoming.data && incoming.data.length > 0 ? (
            <ul className="divide-y divide-border text-xs">
              {incoming.data.map((h) => (
                <li key={h.ref} className="flex justify-between py-xs">
                  <span className="text-muted"><OtherSide party={h.party} address={h.counterparty} /></span>
                  <span dir="ltr" className="font-medium text-foreground">+{formatUsdt(BigInt(h.amount))}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted">{t("noRecentIn")}</p>
          )}
        </div>

        <div className="mt-md flex flex-wrap items-center gap-sm">
          <input
            dir="ltr"
            inputMode="decimal"
            className={`${inputCls} max-w-[12rem]`}
            placeholder="USDT"
            aria-label={t("amount")}
            data-testid="desk-redeem-amount"
            value={amt}
            onChange={(e) => change(e.target.value)}
          />
          <button type="button" className={btn2Cls} disabled={held === 0n} onClick={() => change(formatUsdt(held))}>
            {t("max")}
          </button>
        </div>

        {amount > 0n ? (
          <div className="mt-md rounded-md bg-surface-alt p-md" data-testid="desk-redeem-quote">
            <Row label={t("amount")} value={`${formatUsdt(q.amount)} USDT`} />
            <Row label={t("fee", { fee: feePct })} value={<span data-testid="desk-redeem-fee">−{formatUsdt(q.fee)} USDT</span>} />
            <p className="text-[11px] text-muted">{t("feeTo")}</p>
            <Row label={t("net")} value={<span data-testid="desk-redeem-net" className="font-bold">{formatUsdt(q.net)} USDT</span>} />
            {!over ? <Row label={t("afterRedeem")} value={`${formatUsdt(held - amount)} USDT`} /> : null}
            {s && hasCap(s.cap) ? <Row label={t("headroomAfter")} value={`${formatUsdt(headroomAfterRedeem(s.cap, s.supply, amount))} USDT`} /> : null}
          </div>
        ) : null}
        {over ? <div className="mt-sm"><Msg tone="danger">{t("overBalance")}</Msg></div> : null}
        {lockedUntil ? (
          <div className="mt-sm" data-testid="desk-redeem-locked">
            <Msg>{t("redeemLocked", { time: `\u2068${new Date(lockedUntil * 1000).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}\u2069` })}</Msg>
          </div>
        ) : null}

        <button
          type="button"
          className={`${btnCls} mt-md`}
          disabled={amount === 0n || over || !!lockedUntil || tx.state.status === "pending" || !!tx.state.unknown}
          onClick={redeem}
        >
          {t("redeemCta", { amount: formatUsdt(q.amount), net: formatUsdt(q.net) })}
        </button>
        <TxStatus state={tx.state} />
      </div>
    </Card>
  );
}
