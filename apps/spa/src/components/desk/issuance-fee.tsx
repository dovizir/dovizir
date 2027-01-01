"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, TxStatus, btnCls } from "@/components/v1d-ui";
import { useTx, useV1 } from "@/lib/v1d/use-v1d";
import { costTreasuryAbi, guardAbi } from "@/lib/v1d/abi";
import { groupUsdt as num } from "@/lib/v1d/desk-math";
import { REDEEM_FEE_BPS } from "@dovizir/sdk";
import { MAX_FEE_BPS, MAX_REDEEM_BPS, MIN_REFILL, FEE_NOTICE_DAYS, bpsPercent, depositQuote, pendingRaise } from "@/lib/v1d/issuance-fee";

const iso = (s: string) => `⁦${s}⁩`;
const usdt = (v: bigint) => iso(`${num(v)} USDT`);
const pct = (bps: bigint | number) => iso(`${bpsPercent(bps)}%`);

export function useFeeDate() {
  const locale = useLocale();
  return (ts: number) => `⁨${new Date(ts * 1000).toLocaleDateString(locale, { dateStyle: "medium" })}⁩`;
}

/** The rate now, and any announced raise. */
export function useChargeRate() {
  const a = useV1();
  const pc = usePublicClient();
  return useQuery({
    queryKey: ["charge-rate"],
    enabled: !!pc,
    refetchInterval: 10_000,
    queryFn: async () => {
      const g = { address: a.protocolGuard, abi: guardAbi } as const;
      const [bps, pendingBps, pendingAt] = await Promise.all([
        pc!.readContract({ ...g, functionName: "issuanceFeeBps" }),
        pc!.readContract({ ...g, functionName: "pendingFeeBps" }),
        pc!.readContract({ ...g, functionName: "pendingFeeAt" }),
      ]);
      return { bps, pending: pendingRaise(pendingBps, Number(pendingAt), Math.floor(Date.now() / 1000)) };
    },
  });
}

/** The redeem fee rate now, and any announced raise. */
export function useRedeemRate() {
  const a = useV1();
  const pc = usePublicClient();
  return useQuery({
    queryKey: ["redeem-rate"],
    enabled: !!pc,
    refetchInterval: 10_000,
    queryFn: async () => {
      const g = { address: a.protocolGuard, abi: guardAbi } as const;
      const [bps, pendingBps, pendingAt] = await Promise.all([
        pc!.readContract({ ...g, functionName: "redeemFeeBps" }),
        pc!.readContract({ ...g, functionName: "pendingRedeemBps" }),
        pc!.readContract({ ...g, functionName: "pendingRedeemAt" }),
      ]);
      return { bps, pending: pendingRaise(pendingBps, Number(pendingAt), Math.floor(Date.now() / 1000)) };
    },
  });
}

/** The rate for a quote: the chain's, or the starting 0.2% until it is read. */
export function useRedeemBps(): bigint {
  return useRedeemRate().data?.bps ?? REDEEM_FEE_BPS;
}

/** "0.2%" for the rate in force, isolated for right-to-left sentences. */
export function useRedeemPct(): string {
  return pct(useRedeemBps());
}

/** The running-costs treasury, and what it has set aside for `desk`'s gas. */
export function useCostTreasury(desk?: Hex) {
  const a = useV1();
  const pc = usePublicClient();
  return useQuery({
    queryKey: ["cost-treasury", desk ?? null],
    enabled: !!pc && BigInt(a.costTreasury) !== 0n,
    refetchInterval: 10_000,
    queryFn: async () => {
      const c = { address: a.costTreasury, abi: costTreasuryAbi } as const;
      const [held, reserve, due, lastYear, paidOut, donated, charity, sacrificed, redeemFees, credit, allCredit, refused] = await Promise.all([
        pc!.readContract({ ...c, functionName: "funds" }),
        pc!.readContract({ ...c, functionName: "reserve" }),
        pc!.readContract({ ...c, functionName: "claimsDue" }),
        pc!.readContract({ ...c, functionName: "approvedLastYear" }),
        pc!.readContract({ ...c, functionName: "totalPaidForCosts" }),
        pc!.readContract({ ...c, functionName: "totalDonated" }),
        pc!.readContract({ ...c, functionName: "totalToCharity" }),
        pc!.readContract({ ...c, functionName: "totalSacrificed" }),
        pc!.readContract({ ...c, functionName: "totalRedeemFees" }),
        desk ? pc!.readContract({ ...c, functionName: "gasCredit", args: [desk] }) : Promise.resolve(0n),
        pc!.readContract({ ...c, functionName: "totalGasCredit" }),
        pc!.readContract({ ...c, functionName: "totalOwed" }),
      ]);
      return { held, reserve, due, lastYear, paidOut, donated, charity, sacrificed, redeemFees, credit, allCredit, refused };
    },
  });
}

export function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-md py-[2px]">
      <span className="text-muted">{label}</span>
      <span dir="ltr" className={strong ? "font-bold text-foreground" : "font-medium text-foreground"}>{value}</span>
    </div>
  );
}

/** Where the money goes: public figures, read from the contract. */
export function TreasuryFigures() {
  const t = useTranslations("fee");
  const q = useCostTreasury();
  if (!q.data) return null;
  const s = q.data;
  return (
    <div data-testid="treasury-figures">
      <Line label={t("held")} value={usdt(s.held)} />
      <Line label={t("redeemFees")} value={usdt(s.redeemFees)} />
      <Line label={t("owed")} value={usdt(s.due)} />
      <Line label={t("approvedYear")} value={usdt(s.lastYear)} />
      <Line label={t("takenAll")} value={usdt(s.paidOut)} />
      <Line label={t("toCharity")} value={usdt(s.charity)} />
      <Line label={t("donated")} value={usdt(s.donated)} />
      <Line label={t("unpaid")} value={usdt(s.sacrificed)} />
      <p className="mt-xs text-xs text-muted">{t("charityRule", { reserve: usdt(s.reserve) })}</p>
    </div>
  );
}

/** The rate, the desk's share waiting for gas, and the public figures. */
export function IssuanceFeeCard({ desk }: { desk: Hex | undefined }) {
  const t = useTranslations("fee");
  const a = useV1();
  const qc = useQueryClient();
  const date = useFeeDate();
  const rate = useChargeRate().data;
  const credit = useCostTreasury(desk).data?.credit ?? 0n;
  const redeem = useRedeemRate().data;
  const tx = useTx();
  if (!desk || !rate) return null;
  return (
    <Card title={t("title")} hint={t("hint", { ceiling: pct(MAX_FEE_BPS), days: FEE_NOTICE_DAYS })}>
      <div className="text-sm" data-testid="issuance-fee-card">
        <p className="mb-sm font-semibold text-foreground" data-testid="fee-rate">{t("active", { rate: pct(rate.bps) })}</p>
        {rate.pending ? (
          <p className="mb-sm font-medium text-danger" data-testid="fee-pending">
            {t("pending", { rate: pct(rate.pending.bps), date: date(rate.pending.at) })}
          </p>
        ) : null}
        {redeem ? (
          <>
            <p className="mb-sm text-foreground" data-testid="redeem-rate">{t("redeemActive", { rate: pct(redeem.bps), ceiling: pct(MAX_REDEEM_BPS) })}</p>
            {redeem.pending ? (
              <p className="mb-sm font-medium text-danger" data-testid="redeem-pending">
                {t("redeemPending", { rate: pct(redeem.pending.bps), date: date(redeem.pending.at) })}
              </p>
            ) : null}
          </>
        ) : null}
        {credit >= MIN_REFILL ? (
          <div className="mb-md rounded-md bg-surface-alt p-md">
            <p className="text-xs text-foreground" data-testid="fee-credit">{t("credit", { amount: usdt(credit) })}</p>
            <button
              type="button"
              className={`${btnCls} mt-sm`}
              data-testid="fee-refill"
              disabled={tx.state.status === "pending"}
              onClick={async () => {
                await tx.send({ address: a.costTreasury, abi: costTreasuryAbi, functionName: "refill", args: [desk] });
                for (const k of ["cost-treasury", "tank"]) void qc.invalidateQueries({ queryKey: [k] });
              }}
            >
              {t("refill")}
            </button>
            <TxStatus state={tx.state} />
          </div>
        ) : null}
        <h3 className="mb-xs text-xs font-semibold text-muted">{t("whereTitle")}</h3>
        <TreasuryFigures />
      </div>
    </Card>
  );
}

/** Shown before a deposit: what is paid in, the charge, and the hawala received. */
export function DepositCostSummary({ amount }: { amount: bigint }) {
  const t = useTranslations("fee");
  const q = useChargeRate();
  if (amount <= 0n) return null;
  if (!q.data) return <p className="text-xs text-muted">{q.isError ? t("unreadable") : t("loading")}</p>;
  const c = depositQuote(amount, q.data.bps);
  return (
    <div className="mt-sm rounded-md bg-surface-alt p-md text-xs" data-testid="deposit-cost">
      <Line label={t("costPay")} value={`${num(amount)} USDT`} />
      <Line label={t("costFee", { rate: pct(q.data.bps) })} value={`${num(c.fee)} USDT`} />
      <Line label={t("costGet")} value={`${num(c.minted)} USDT`} strong />
    </div>
  );
}
