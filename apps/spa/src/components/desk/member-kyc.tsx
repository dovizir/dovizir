"use client";

import { useState } from "react";
import { HelpLink } from "@/components/help/help-link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { ScanButton } from "@/components/v1d-scan";
import { privateGet } from "@/lib/indexer";
import { useRampSession } from "@/lib/ramp-auth";
import { kycAbi, memberAbi } from "@/lib/v1d/abi";
import { short, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { useAccountInput } from "@/lib/v1d/use-account-input";

const TIERS = [1, 2] as const;

function TierSelect({ value, onChange, label }: { value: number; onChange: (v: number) => void; label: string }) {
  const t = useTranslations("v1g2");
  return (
    <select
      aria-label={label}
      className="rounded-md border border-border bg-surface-alt px-sm py-xs text-sm text-foreground"
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
    >
      {TIERS.map((n) => (
        <option key={n} value={n}>{t(`tier${n}`)}</option>
      ))}
    </select>
  );
}

/** One member: its KYC level (chain), a KycRegistry.attest to change it, and removal. */
function MemberKycRow({ member, tier, onDone }: { member: Hex; tier: number; onDone: () => void }) {
  const t = useTranslations("v1g2");
  const a = useV1();
  const tx = useTx();
  const [next, setNext] = useState(Math.min(tier + 1, 2));
  return (
    <li className="py-sm" data-testid="member-kyc-row" data-member={member.toLowerCase()} data-tier={tier}>
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <span className="flex flex-col">
          <span dir="ltr" className="font-mono text-xs text-foreground">{short(member)}</span>
          <span className="text-[11px] text-muted">{t("currentTier")}: {tier === 1 || tier === 2 ? t(`tier${tier}`) : "—"}</span>
        </span>
        <span className="flex flex-wrap items-center gap-sm">
          <TierSelect value={next} onChange={setNext} label={t("setTier")} />
          <button
            type="button"
            className={btnCls}
            disabled={tx.state.status === "pending"}
            onClick={async () => {
              const h = await tx.send({ address: a.kycRegistry, abi: kycAbi, functionName: "attest", args: [member, next] });
              if (h) onDone();
            }}
          >
            {t("setTier")}
          </button>
          <button
            type="button"
            className={btn2Cls}
            data-testid="member-remove"
            disabled={tx.state.status === "pending"}
            onClick={async () => {
              if (!window.confirm(t("removeAsk"))) return;
              if (await tx.send({ address: a.memberRegistry, abi: memberAbi, functionName: "removeMember", args: [member] })) onDone();
            }}
          >
            {t("remove")}
          </button>
        </span>
      </div>
      <TxStatus state={tx.state} />
    </li>
  );
}

/**
 * KYC for EXISTING members (their first level comes with the approval).
 * KycRegistry.attest only accepts the member's own sarraf; a lower tier is an
 * ordinary attestation, the same tier refreshes the timestamp. There is no
 * level 0: to take KYC away, the desk removes the member.
 */
export function MemberKycPanel() {
  const t = useTranslations("v1g2");
  const tv = useTranslations("v1d");
  const tu = useTranslations("v1ui");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const qc = useQueryClient();
  const session = useRampSession();
  const [raw, setRaw] = useState("");
  const target = useAccountInput(raw);

  const members = useQuery({
    queryKey: ["v1g2-members-kyc", address],
    enabled: !!address && !!pc,
    refetchInterval: 30_000,
    retry: 0,
    queryFn: async () => {
      const list = (await session.wrap(() => privateGet<{ members?: Hex[] }>(`/sarraf/${address}`))).members ?? [];
      const tiers = await Promise.all(
        list.map((m) => pc!.readContract({ address: a.kycRegistry, abi: kycAbi, functionName: "tierOf", args: [m] })),
      );
      return list.map((m, i) => ({ member: m, tier: Number(tiers[i]) }));
    },
  });

  const one = useQuery({
    queryKey: ["v1g2-member-one", target.address],
    enabled: !!target.address && !!pc,
    queryFn: async () => {
      const [sarraf, tier] = await Promise.all([
        pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "sarrafOf", args: [target.address!] }),
        pc!.readContract({ address: a.kycRegistry, abi: kycAbi, functionName: "tierOf", args: [target.address!] }),
      ]);
      return { mine: sarraf.toLowerCase() === address?.toLowerCase(), tier: Number(tier) };
    },
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["v1g2-members-kyc"] });
    void qc.invalidateQueries({ queryKey: ["v1g2-member-one"] });
  };

  if (!address) return null;
  return (
    <Card title={t("kycTitle")} hint={t("kycHint")} help={<HelpLink audience="desk" article="kyc" />}>
      <div className="flex flex-wrap items-start gap-sm">
        <input dir="ltr" className={`${inputCls} flex-1`} placeholder={tu("handleOrAddress")} aria-label={t("findMember")} value={raw} onChange={(e) => setRaw(e.target.value)} />
        <ScanButton onText={setRaw} />
      </div>
      {target.state === "invalid" ? <p className="mt-sm text-xs text-danger">{tv("badAddress")}</p> : null}
      {target.state === "notFound" ? <p className="mt-sm text-xs text-danger">{t("handleNotFound")}</p> : null}
      {target.state === "notYours" ? <p className="mt-sm text-xs text-danger">{tv("notYourMember")}</p> : null}
      {target.address && target.handle ? (
        <p className="mt-sm text-xs text-muted">{t("resolvesTo")}: <span dir="ltr" className="font-mono">{short(target.address)}</span></p>
      ) : null}
      {target.address && one.data && !one.data.mine ? <div className="mt-sm"><Msg tone="danger">{tv("notYourMember")}</Msg></div> : null}
      {target.address && one.data?.mine ? (
        <ul className="mt-sm"><MemberKycRow key={`${target.address}-${one.data.tier}`} member={target.address} tier={one.data.tier} onDone={refresh} /></ul>
      ) : null}

      <h3 className="mb-xs mt-lg text-sm font-semibold text-foreground">{t("membersListTitle")}</h3>
      {members.isError ? (
        <p className="text-xs text-muted">{t("indexerDown")}</p>
      ) : members.data && members.data.length === 0 ? (
        <p className="text-xs text-muted">{t("noMembersYet")}</p>
      ) : (
        <ul className="divide-y divide-border">
          {members.data?.map((m) => (
            <MemberKycRow key={`${m.member}-${m.tier}`} member={m.member} tier={m.tier} onDone={refresh} />
          ))}
        </ul>
      )}
    </Card>
  );
}
