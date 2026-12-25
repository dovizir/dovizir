"use client";

import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, Msg } from "@/components/v1d-ui";
import { useV1 } from "@/lib/v1d/use-v1d";
import { guardAbi, poolAbi, registryAbi } from "@/lib/v1d/abi";
import { formatUsdt } from "@/lib/v1d/desk-math";
import {
  EARLY_VOLUME,
  FEE_ACTIVATION_VOLUME,
  activationPercent,
  bpsPercent,
  exemption,
  issueCost,
  payingBps,
  type FeeState,
} from "@/lib/v1d/issuance-fee";

export type DeskFee = FeeState & { backing: bigint; outstanding: bigint };

/** Network fee state plus, for `desk`, its standing and free backing. */
export function useDeskFee(desk: Hex | undefined) {
  const a = useV1();
  const pc = usePublicClient();
  return useQuery<DeskFee>({
    queryKey: ["issuance-fee", desk],
    enabled: !!desk && !!pc,
    refetchInterval: 10_000,
    queryFn: async () => {
      const pool = { address: a.reservePool, abi: poolAbi } as const;
      const [totalIssued, activatedAt, deployedAt, rateBps, issuedBeforeFee, firstCertifiedAt, backing, outstanding] =
        await Promise.all([
          pc!.readContract({ ...pool, functionName: "totalIssued" }),
          pc!.readContract({ ...pool, functionName: "feeActivatedAt" }),
          pc!.readContract({ ...pool, functionName: "deployedAt" }),
          pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "issuanceFeeBps" }),
          pc!.readContract({ ...pool, functionName: "issuedBeforeFee", args: [desk!] }),
          pc!.readContract({ address: a.sarrafRegistry, abi: registryAbi, functionName: "firstCertifiedAt", args: [desk!] }),
          pc!.readContract({ ...pool, functionName: "backingOf", args: [desk!] }),
          pc!.readContract({ ...pool, functionName: "outstandingOf", args: [desk!] }),
        ]);
      return {
        totalIssued,
        activatedAt: Number(activatedAt),
        deployedAt: Number(deployedAt),
        rateBps,
        issuedBeforeFee,
        firstCertifiedAt: Number(firstCertifiedAt),
        backing,
        outstanding,
      };
    },
  });
}

const nowS = () => Math.floor(Date.now() / 1000);
const iso = (s: string) => `⁦${s}⁩`;
const usdt = (v: bigint) => iso(`${formatUsdt(v)} USDT`);

export function useFeeDate() {
  const locale = useLocale();
  return (ts: number) => `⁨${new Date(ts * 1000).toLocaleDateString(locale, { dateStyle: "medium" })}⁩`;
}

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-md py-[2px]">
      <span className="text-muted">{label}</span>
      <span dir="ltr" className={strong ? "font-bold text-foreground" : "font-medium text-foreground"}>{value}</span>
    </div>
  );
}

/** Progress to $10M, the current rate and this desk's exemption. */
export function IssuanceFeeCard({ desk }: { desk: Hex | undefined }) {
  const t = useTranslations("fee");
  const date = useFeeDate();
  const q = useDeskFee(desk);
  if (!desk || !q.data) return null;
  const s = q.data;
  const now = nowS();
  const ex = exemption(s, now);
  const pct = activationPercent(s.totalIssued);
  const rate = iso(`${bpsPercent(s.rateBps)}%`);
  return (
    <Card title={t("title")} hint={t("hint", { volume: usdt(FEE_ACTIVATION_VOLUME), ceiling: iso("0.1%") })}>
      <div className="text-sm" data-testid="issuance-fee-card">
        <p className="mb-sm font-semibold text-foreground" data-testid="fee-rate">
          {s.activatedAt === 0
            ? t("notActive", { rate })
            : ex.kind === "exempt"
              ? t("activeExempt", { rate })
              : t("active", { rate })}
        </p>
        {s.activatedAt === 0 ? (
          <>
            <Line label={t("progress")} value={`${formatUsdt(s.totalIssued)} / ${formatUsdt(FEE_ACTIVATION_VOLUME)} USDT`} />
            <div className="my-xs h-2 overflow-hidden rounded-pill bg-surface-alt" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
            </div>
          </>
        ) : null}
        <p className="mt-sm text-xs text-muted" data-testid="fee-exemption">
          {ex.kind === "exempt"
            ? t("exExempt", { date: date(ex.until) })
            : ex.kind === "qualified"
              ? t("exQualified")
              : ex.kind === "ended"
                ? t("exEnded", { date: date(ex.at) })
                : ex.kind === "none"
                  ? t("exNone")
                  : t(ex.certified ? "exEarning" : "exEarningUncertified", {
                      volume: usdt(EARLY_VOLUME),
                      issued: usdt(ex.issued),
                      date: date(ex.certifyBy),
                    })}
        </p>
      </div>
    </Card>
  );
}

/** Shown before an issue is confirmed: the fee and what the deposit must cover. */
export function IssueCostSummary({ desk, amount }: { desk: Hex | undefined; amount: bigint }) {
  const t = useTranslations("fee");
  const q = useDeskFee(desk);
  if (!desk || amount <= 0n) return null;
  if (!q.data) return <p className="text-xs text-muted">{q.isError ? t("unreadable") : t("loading")}</p>;
  const s = q.data;
  const bps = payingBps(s, nowS());
  const c = issueCost(amount, bps, s.backing, s.outstanding);
  return (
    <div className="rounded-md bg-surface-alt p-md text-xs" data-testid="issue-cost">
      <Line label={t("costAmount")} value={`${formatUsdt(amount)} USDT`} />
      <Line label={t("costFee", { rate: iso(`${bpsPercent(bps)}%`) })} value={`${formatUsdt(c.fee)} USDT`} />
      <Line label={t("costNeeded")} value={`${formatUsdt(c.needed)} USDT`} strong />
      <Line label={t("costFree")} value={`${formatUsdt(c.free)} USDT`} />
      {c.shortfall > 0n ? <div className="mt-sm"><Msg tone="danger">{t("costShort", { amount: usdt(c.shortfall) })}</Msg></div> : null}
      {s.activatedAt === 0 && s.totalIssued + amount > FEE_ACTIVATION_VOLUME ? (
        <p className="mt-sm text-muted">{t("costCrossing")}</p>
      ) : null}
    </div>
  );
}

/** True only when the chain says this issue cannot fit; unknown never blocks. */
export function useIssueShort(desk: Hex | undefined, amount: bigint): boolean {
  const q = useDeskFee(desk);
  if (!q.data || amount <= 0n) return false;
  return issueCost(amount, payingBps(q.data, nowS()), q.data.backing, q.data.outstanding).shortfall > 0n;
}
