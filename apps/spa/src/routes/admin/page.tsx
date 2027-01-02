"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient, useReadContract } from "wagmi";
import { formatEther } from "viem";
import { Card, Row, Msg } from "@/components/v1d-ui";
import { guardAbi, paymasterAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { indexer } from "@/lib/indexer";
import { getChain, recoveryModuleAbi } from "@dovizir/sdk";
import { useSearchParams } from "react-router-dom";
import { SarrafRequests } from "./sarraf-requests";
import { DONOR_PLEDGES } from "@/lib/support/flag";
import { SHOP_ESCROW } from "@/lib/shop/flag";
import { ShopAdminSection } from "@/components/shop/admin-section";
import { ControlGroups } from "@/components/maintainer/controls";
import { BrowserWalletConnect } from "@/components/maintainer/controls/shared";
import { BusinessAdmin, useBusinessApprover } from "@/components/maintainer/controls/business";
import { RecoveryReview } from "@/components/maintainer/controls/recovery";
import { OpsDashboard } from "@/components/maintainer/health";
import { MoneyGroups } from "@/components/maintainer/money";
import { PledgeRegister } from "@/components/maintainer/money/pledges";

/** The chain's gas coin (CELO in production). */
const COIN = getChain().nativeCurrency.symbol;

export default function AdminPage() {
  const t = useTranslations("v1d");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const to = useTranslations("v1ops");
  const [params, setParams] = useSearchParams();
  const wanted = params.get("tab");
  const tab = wanted === "ops" || wanted === "recovery" || wanted === "requests" || (DONOR_PLEDGES && wanted === "pledges") || (SHOP_ESCROW && wanted === "shopping") ? wanted : "console";
  const tr = useTranslations("recovery");
  const ts = useTranslations("support");
  const ta = useTranslations("askSarraf");
  const tShop = useTranslations("shopping");
  // The dedicated recovery wallet may open the review queue, and nothing else.
  const signer = useReadContract({ address: a.recoveryModule, abi: recoveryModuleAbi, functionName: "dovizirRecoverer" });
  const isSigner = !!address && signer.data?.toLowerCase() === address.toLowerCase();
  // So may the business approver its own console.
  const approver = useBusinessApprover();
  const isApprover = !!address && approver?.toLowerCase() === address.toLowerCase();

  const data = useQuery({
    queryKey: ["v1d-admin", address],
    enabled: !!address && !!pc,
    refetchInterval: 15_000,
    queryFn: async () => {
      const [maintainer, paused, until, deposit, eth] = await Promise.all([
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "maintainer" }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "paused" }),
        pc!.readContract({ address: a.protocolGuard, abi: guardAbi, functionName: "pausedUntil" }),
        pc!.readContract({ address: a.paymaster, abi: paymasterAbi, functionName: "maintainerFund" }),
        pc!.getBalance({ address: address! }),
      ]);
      return { maintainer, paused, until: Number(until), deposit, eth };
    },
  });
  const stats = useQuery({ queryKey: ["v1d-admin", "stats"], retry: 0, queryFn: ({ signal }) => indexer.stats(signal) });

  if (!address)
    return (
      <div className="flex flex-col gap-md">
        <Msg>{t("connectFirst")}</Msg>
        <BrowserWalletConnect />
      </div>
    );
  if (data.isLoading) return <p className="text-sm text-muted">{t("loading")}</p>;
  const d = data.data;
  if (isSigner && d && d.maintainer.toLowerCase() !== address.toLowerCase())
    return (
      <div className="flex flex-col gap-lg">
        <RecoveryReview />
        <BrowserWalletConnect />
      </div>
    );
  if (isApprover && d && d.maintainer.toLowerCase() !== address.toLowerCase())
    return (
      <div className="flex flex-col gap-lg">
        <BusinessAdmin />
        <BrowserWalletConnect />
      </div>
    );
  if (!d || d.maintainer.toLowerCase() !== address.toLowerCase())
    return (
      <div className="flex flex-col gap-md">
        <Msg tone="danger">{t("notAuthorised")}</Msg>
        <BrowserWalletConnect />
      </div>
    );

  const tabs = (
    <div role="tablist" className="flex flex-wrap gap-xs border-b border-border">
      {(["console", "ops", "recovery", "requests", ...(DONOR_PLEDGES ? (["pledges"] as const) : []), ...(SHOP_ESCROW ? (["shopping"] as const) : [])] as const).map((k) => (
        <button key={k} type="button" role="tab" aria-selected={tab === k} data-testid={`admin-tab-${k}`}
          className={`-mb-px border-b-2 px-md py-sm text-sm font-medium ${tab === k ? "border-primary text-primary" : "border-transparent text-muted"}`}
          onClick={() => setParams(k === "console" ? {} : { tab: k }, { replace: true })}>
          {k === "shopping" ? tShop("nav") : k === "pledges" ? ts("adminTab") : k === "requests" ? ta("adminTab") : k === "recovery" ? tr("adminTab") : to(k === "ops" ? "tabOps" : "tabConsole")}
        </button>
      ))}
    </div>
  );

  if (tab === "recovery")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <RecoveryReview />
      </div>
    );

  if (tab === "requests")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <SarrafRequests />
      </div>
    );

  if (tab === "shopping")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <ShopAdminSection />
      </div>
    );
  if (tab === "pledges")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <PledgeRegister />
      </div>
    );

  if (tab === "ops")
    return (
      <div className="flex flex-col gap-lg">
        {tabs}
        <OpsDashboard />
      </div>
    );

  return (
    <div className="flex flex-col gap-xl">
      {tabs}
      <Card title={t("dashboard")}>
        <Row label={t("paymasterDeposit")} value={`${Number(formatEther(d.deposit)).toFixed(5)} ${COIN}`} />
        <Row label={t("yourEth", { coin: COIN })} value={`${Number(formatEther(d.eth)).toFixed(5)} ${COIN}`} />
        <Row label={t("certifiedSarrafs")} value={stats.data ? stats.data.sarrafCount : "—"} />
        <Row label={t("protocolState")} value={d.paused ? t("paused") : t("running")} />
        {d.until ? <Row label={t("pausedUntil")} value={new Date(d.until * 1000).toLocaleString()} /> : null}
        <p className="mt-sm text-xs text-muted">{t("adminGasNote", { coin: COIN })}</p>
      </Card>

      <ControlGroups open />
      <MoneyGroups open />
    </div>
  );
}
