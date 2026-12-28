import { defaultFiat } from "@/lib/fiat";
"use client";

import { useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { formatFiatAmount } from "@/lib/fiat-amount";
import { useMyRate } from "@/lib/hooks/use-my-rate";
import { fiatEquivalent, formatLocaleNumber } from "@/lib/ramp";
import { useAccount } from "wagmi";
import { formatIou, isCourierEnabled, sarrafSlug, type Hex } from "@dovizir/sdk";
import { UnitMark } from "@/components/unit-mark";
import { NotDeployedBanner } from "@/components/not-deployed-banner";
import { useActivity, useIouBalance } from "@/lib/hooks";
import { useQuery } from "@tanstack/react-query";
import { indexer } from "@/lib/indexer";
import { useDovizirWallet } from "@/lib/embedded/use-wallet";
import { SarrafAvatar } from "@/components/sarraf-avatar";
import { useRampSession } from "@/lib/ramp-auth";
import { V1cAwaitingApproval } from "@/components/v1c-awaiting-approval";
import { V1cHandleCard } from "@/components/v1c-handle-form";
import { V1cRecoveryBanner } from "@/components/v1c-recovery-banner";
import { V1cRecoveryPrompt } from "@/components/v1c-recovery-prompt";
import { V1hRecoveryOnboarding } from "@/components/v1h-recovery-onboarding";
import { MigrateBanner } from "@/components/v1ef-migrate";
import { useIsMember, useSponsorCheck } from "@/lib/v1c/hooks";
import { SHOP_CASH_IN } from "@/lib/cashin/flag";
import { SHOP_ESCROW } from "@/lib/shop/flag";
import { V1leaveSponsorWarning } from "@/components/v1leave-sponsor-warning";

/** Home: ONE aggregated IOU number (tranches hidden) + recent activity. */
export default function HomePage() {
  const t = useTranslations("home");
  const tV1 = useTranslations("v1c");
  const tCommon = useTranslations("common");
  const tRamp = useTranslations("ramp.nav");
  const { isConnected } = useAccount();
  const { total, isLoading, reservedTotal } = useIouBalance();
  const tG = useTranslations("v1g1");
  const locale = useLocale();
  const tO = useTranslations("v1orders");
  const tCashIn = useTranslations("cashin");
  const tC = useTranslations("v11courier");
  const tShop = useTranslations("shopping");
  // Local-currency equivalent at the own sarraf's posted buy rate (what they pay per
  // unit). No posted rate, or nothing held → no figure at all, never a 0.
  const myRate = useMyRate(defaultFiat(locale));
  const local = !isLoading && total > 0n ? fiatEquivalent(total, myRate.rate?.buyRate) : null;
  const activity = useActivity();
  const items = activity.data?.items;
  // Full history needs a read session; the home never starts one by itself,
  // only this explicit tap does (one passkey prompt, then 30 minutes).
  const session = useRampSession();
  const [unlocking, setUnlocking] = useState(false);
  async function showFull() {
    setUnlocking(true);
    try {
      await session.ensure();
      await activity.refetch();
    } catch {
      /* declined: keep the glance */
    } finally {
      setUnlocking(false);
    }
  }
  const { joinedSarraf } = useDovizirWallet();
  const member = useIsMember();
  // Name the sarraf that ACTUALLY sponsors this account, not merely the one
  // whose invite was accepted: another sarraf may have added it first.
  const { sponsor } = useSponsorCheck();
  const backer = sponsor ?? joinedSarraf;

  // The party standing behind the money, named where the backing claim is
  // made. The indexer serves a profile only while the sarraf is certified.
  const profile = useQuery({
    queryKey: ["sarraf-profile", backer],
    queryFn: () => indexer.sarrafProfile(backer as string),
    enabled: !!backer,
    staleTime: 5 * 60_000,
  }).data?.profile;

  if (isConnected && !member.isMember && !member.loading) {
    return (
      <div className="flex flex-col gap-xl">
        <V1cRecoveryBanner />
        <MigrateBanner />
        {total > 0n ? (
          <p className="rounded-md bg-surface p-lg text-sm text-foreground shadow-sm" data-testid="await-balance">
            {t("balanceLabel")}: <bdi className="font-bold">{formatIou(total)} USDT</bdi>
          </p>
        ) : null}
        <V1cAwaitingApproval />
        {/* A removed buyer must still reach its orders: deadlines keep running. */}
        {SHOP_ESCROW ? (
          <Link href="/shopping" data-testid="home-shopping" className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm">
            {tShop("title")}
          </Link>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-xl">
      <V1cRecoveryBanner />
      <MigrateBanner />
      <V1leaveSponsorWarning />
      <V1cRecoveryPrompt />
      <V1hRecoveryOnboarding />
      <NotDeployedBanner />
      <V1cHandleCard />

      {/* Two columns when the sarraf has a profile: balance at the start,
          their logo big at the end (right in LTR, left in RTL — flex handles
          the mirroring). Fallback stays the single-column generic card. */}
      <section className="flex items-center gap-lg rounded-lg bg-primary p-xl text-primary-foreground shadow-card">
        <div className="min-w-0 flex-1">
          <p className="text-sm opacity-90">{t("balanceLabel")}</p>
          <p className="mt-sm font-heading text-4xl font-extrabold" dir="ltr">
            {isLoading ? "…" : formatIou(total)}
            <span className="ms-sm text-base font-medium opacity-90">
              <UnitMark onBrand />
            </span>
          </p>
          {reservedTotal > 0n && (
            <p data-testid="balance-reserved" className="mt-xs text-xs font-medium opacity-90">
              {tC("reservedHint", { amount: formatIou(reservedTotal) })}
            </p>
          )}
          {local !== null && (
            <p
              data-testid="balance-irr"
              title={tG("balanceIrrHint")}
              className="mt-xs text-sm font-medium opacity-90"
            >
              {defaultFiat(locale) === "IRR"
                ? tG("balanceIrr", { amount: formatFiatAmount(local, "IRR", locale, { approx: true }) })
                : tG("balanceAfn", { amount: formatLocaleNumber(local, locale) })}
            </p>
          )}
          {profile ? (
            <p className="mt-sm text-xs opacity-90">
              {t("balanceHintNamed", { name: profile.name })}
            </p>
          ) : (
            <p className="mt-sm text-xs opacity-80">{t("balanceHint")}</p>
          )}
        </div>
        {profile && (
          <SarrafAvatar name={profile.name} logo={profile.logo} size="lg" onBrand />
        )}
      </section>

      <div className="grid grid-cols-3 gap-md">
        <Link
          href="/receive"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {tV1("navReceive")}
        </Link>
        <Link
          href="/pay"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {t("quickSend")}
        </Link>
        <Link
          href="/redeem"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {t("quickRedeem")}
        </Link>
      </div>

      <div className="grid grid-cols-3 gap-md">
        <Link
          href="/rates"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {tRamp("rates")}
        </Link>
        <Link
          href="/cash-in"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {tRamp("cashIn")}
        </Link>
        <Link
          href="/cash-out"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {tRamp("cashOut")}
        </Link>
      </div>

      <Link
        href="/orders"
        data-testid="home-my-orders"
        className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
      >
        {tO("myOrders")}
      </Link>

      {SHOP_ESCROW ? (
        <Link
          href="/shopping"
          data-testid="home-shopping"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {tShop("title")}
        </Link>
      ) : null}

      {SHOP_CASH_IN ? (
        <Link
          href="/shop-cash-in"
          data-testid="home-shop-cash-in"
          className="rounded-md bg-surface p-lg text-center text-sm font-medium text-foreground shadow-sm"
        >
          {tCashIn("title")}
        </Link>
      ) : null}

      {isCourierEnabled() && (
        <Link
          href="/courier"
          data-testid="home-courier"
          className="rounded-md border border-primary bg-surface p-lg text-center text-sm font-medium text-primary shadow-sm"
        >
          {tC("navCourier")}
        </Link>
      )}

      {/* v1: every transfer is sponsored — no daily "friendly transfer" quota card. */}

      <section>
        <h2 className="mb-md text-lg font-medium text-foreground">
          {t("activityTitle")}
        </h2>
        {!isConnected ? (
          <p className="rounded-md bg-surface p-lg text-sm text-muted">
            {tCommon("notConnected")}
          </p>
        ) : !items || items.length === 0 ? (
          <p className="rounded-md bg-surface p-lg text-sm text-muted">
            {t("activityEmpty")}
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-md bg-surface shadow-sm">
            {items.map((item) => (
              <li
                key={`${item.key}-${item.direction}`}
                className="flex items-center justify-between gap-md p-lg"
              >
                <div>
                  <p className="text-sm font-medium text-foreground">
                    {item.direction === "in"
                      ? t("activityReceived")
                      : t("activitySent")}
                  </p>
                  {/* Cash-in (from your own sarraf) and redeem: name what happened. */}
                  {item.party && (
                    <p className="text-xs text-muted" dir="auto" data-testid="activity-party">
                      {item.party.kind === "protocol" ||
                      (item.direction === "in" && item.party.kind === "sarraf" && backer && item.party.slug === sarrafSlug(backer as Hex)) ? (
                        item.direction === "in" ? t("activityIssued") : t("activityRedeemed")
                      ) : item.party.kind === "sarraf" ? (
                        item.party.name ?? <span dir="ltr">{item.party.handle ? `@${item.party.handle}` : item.party.slug}</span>
                      ) : item.party.handle ? (
                        <span dir="ltr">@{item.party.handle}</span>
                      ) : (
                        t("activityMember")
                      )}
                    </p>
                  )}
                </div>
                <span
                  dir="ltr"
                  className={`text-sm font-bold ${
                    item.direction === "in" ? "text-success" : "text-danger"
                  }`}
                >
                  {item.direction === "in" ? "+" : "−"}
                  {formatIou(item.amount)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {isConnected && activity.data && !activity.data.full ? (
          <button
            type="button"
            onClick={showFull}
            disabled={unlocking}
            data-testid="activity-show-full"
            className="mt-sm w-full rounded-md bg-surface p-md text-sm font-medium text-primary shadow-sm disabled:opacity-60"
          >
            {t("activityShowFull")}
          </button>
        ) : null}
      </section>
    </div>
  );
}
