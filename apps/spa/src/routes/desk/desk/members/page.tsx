"use client";

import { CertNotice } from "@/components/desk/cert-notice";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import type { Hex } from "viem";
import { Card, TxStatus, Msg, inputCls, btnCls, btn2Cls } from "@/components/v1d-ui";
import { ScanButton } from "@/components/v1d-scan";
import { kycAbi, memberAbi } from "@/lib/v1d/abi";
import { INDEXER_URL } from "@/lib/indexer";
import { useShopMark } from "@/lib/ramp-auth";
import { short, useDeskQueue, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { MemberKycPanel } from "@/components/desk/member-kyc";
import { NewSarrafCard } from "@/components/desk/new-sarraf-card";
import { BusinessDetailsCard } from "@/components/desk/business-card";
import { useSarrafState } from "@/components/v1d-ledger";
import { consentUsable, newSarrafNeeds } from "@/lib/v1d/new-sarraf";
import { InviteCard } from "@/components/desk/invite-card";
import { RevokeHandle } from "@/components/desk/revoke-handle";
import { CheckCode } from "@/components/check-code";
import { HelpLink } from "@/components/help/help-link";
import { getChainId, getProtocolGuard } from "@dovizir/sdk";
import { verifyJoinRequest, type JoinRow } from "@/lib/v1h/verify-join";

type Req = JoinRow & { account: Hex; createdAt: number; verified: boolean };

function RequestRow({ r, onDone, dismiss }: { r: Req; onDone: () => void; dismiss: (a: string) => Promise<unknown> }) {
  const t = useTranslations("v1d");
  const locale = useLocale();
  const th = useTranslations("v1h");
  const a = useV1();
  const tx = useTx();
  const markShop = useShopMark();
  const s = useSarrafState().data;
  const tn = useTranslations("newSarraf");
  // Without a live certification the registry wants the account's own consent.
  const needsConsent = !!s && !s.live;
  const consented = consentUsable(r.consent, s?.chainNow ?? 0);
  const ready = !!s && !s.suspended && (s.live || (consented && newSarrafNeeds(s.newcomer).length === 0));
  const [idChecked, setIdChecked] = useState(false);
  const [shop, setShop] = useState(() => localStorage.getItem(`v1d-shop-${r.account}`) === "1");

  async function approve() {
    if (!r.verified || !ready) return;
    const h = await tx.send(
      needsConsent
        ? { address: a.memberRegistry, abi: memberAbi, functionName: "addMemberWithConsent", args: [r.account, BigInt(r.consent!.deadline), r.consent!.signature] }
        : { address: a.memberRegistry, abi: memberAbi, functionName: "addMember", args: [r.account] },
    );
    if (!h) return;
    if (shop) localStorage.setItem(`v1d-shop-${r.account}`, "1");
    if (idChecked) await tx.send({ address: a.kycRegistry, abi: kycAbi, functionName: "attest", args: [r.account, 1] });
    if (shop) await markShop(r.account).catch(() => undefined); // server copy: survives a browser change
    await dismiss(r.account).catch(() => undefined);
    onDone();
  }

  return (
    <li className="py-md">
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <div>
          <p className="text-sm font-medium text-foreground" dir="auto">{r.name}</p>
          <p className="text-xs text-muted">
            <span dir="ltr" className="break-all font-mono">{r.account}</span> · {new Date(r.createdAt * (r.createdAt < 1e12 ? 1000 : 1)).toLocaleString(locale)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-md text-xs text-foreground">
          <label className="flex items-center gap-xs">
            <input type="checkbox" checked={idChecked} onChange={(e) => setIdChecked(e.target.checked)} /> {t("idChecked")}
          </label>
          <label className="flex items-center gap-xs">
            <input type="checkbox" checked={shop} onChange={(e) => setShop(e.target.checked)} /> {t("shopTag")}
          </label>
          <button className={btnCls} disabled={!r.verified || !ready || tx.state.status === "pending"} onClick={approve}>{t("approve")}</button>
          <button className={btn2Cls} disabled={tx.state.status === "pending"} onClick={() => dismiss(r.account).then(onDone)}>{t("dismiss")}</button>
        </div>
      </div>
      {r.verified ? (
        // From the address this button adds (its signature was just checked).
        <p className="mt-xs text-xs text-muted">
          {th("checkJoinCode")}{" "}
          <CheckCode address={r.account} testid="join-code" className="text-base" />
        </p>
      ) : (
        <p role="alert" data-testid="join-unverified" className="mt-xs rounded-md bg-danger/10 p-md text-xs font-semibold text-danger">{th("unverified")}</p>
      )}
      {needsConsent && !consented ? <p className="mt-xs text-xs text-danger" data-testid="join-no-consent">{tn("noConsent")}</p> : null}
      <TxStatus state={tx.state} />
    </li>
  );
}

export default function MembersPage() {
  const t = useTranslations("v1d");
  const tu = useTranslations("v1ui");
  const tg = useTranslations("v1g2");
  const { address } = useAccount();
  const pc = usePublicClient();
  const tn = useTranslations("newSarraf");
  const s = useSarrafState().data;
  const a = useV1();
  const qc = useQueryClient();
  const queue = useDeskQueue();
  const [loaded, setLoaded] = useState(false);
  const [paste, setPaste] = useState("");
  const [manualIdChecked, setManualIdChecked] = useState(false);
  const manual = useTx();

  const list = useQuery({
    queryKey: ["v1d-queue", address],
    enabled: loaded && !!address,
    refetchInterval: 20_000,
    retry: 0,
    queryFn: async () => {
      const reqs = await queue.call();
      const flags = await Promise.all(
        reqs.map((r) => pc!.readContract({ address: a.memberRegistry, abi: memberAbi, functionName: "isMember", args: [r.account] })),
      );
      return Promise.all(
        reqs
          .filter((_, i) => !flags[i])
          .map(async (r) => ({
            ...r,
            verified: await verifyJoinRequest(r, address!, getChainId(), getProtocolGuard(), (x) => pc!.verifyTypedData(x)),
          })),
      );
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["v1d-queue"] });

  const memberCount = useQuery({
    queryKey: ["v1d-count", address],
    enabled: !!address,
    retry: 0,
    queryFn: async () => {
      const r = await fetch(`${INDEXER_URL}/sarraf/${address}`); // the count is public
      return ((await r.json()) as { memberCount: number }).memberCount;
    },
  });

  const target = useAccountInput(paste);
  const account = target.address;

  /** Same as a queue approval: add the member, then vouch tier 1 if ID was checked. */
  async function approveManual() {
    if (!account) return;
    const h = await manual.send({ address: a.memberRegistry, abi: memberAbi, functionName: "addMember", args: [account] });
    if (h && manualIdChecked) {
      await manual.send({ address: a.kycRegistry, abi: kycAbi, functionName: "attest", args: [account, 1] });
    }
    if (h) {
      setManualIdChecked(false);
      void qc.invalidateQueries({ queryKey: ["v1g2-members-kyc"] });
    }
    refresh();
  }

  if (!address) return <Msg>{t("connectFirst")}</Msg>;
  // Once Dovizir has confirmed the business, its card is out of the daily way.
  const confirmed = !!s?.approved && !s.approvalEndsAt;

  return (
    <div className="flex flex-col gap-xl">
      <CertNotice />
      <NewSarrafCard />
      {s && !confirmed ? <BusinessDetailsCard /> : null}
      <InviteCard />
      <Card title={t("membersTitle")} hint={t("membersHint")} help={<HelpLink audience="desk" article="invite" />}>
        {memberCount.data !== undefined ? <p className="mb-md text-xs text-muted">{t("memberCount")}: <span dir="ltr">{memberCount.data}</span></p> : null}
        {!loaded ? (
          <button className={btnCls} onClick={() => setLoaded(true)}>{t("showRequests")}</button>
        ) : list.isLoading ? (
          <p className="text-sm text-muted">{t("loading")}</p>
        ) : list.isError ? (
          <Msg tone="danger">{t("queueError")}</Msg>
        ) : list.data && list.data.length === 0 ? (
          <p className="text-sm text-muted">{t("noRequests")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {list.data?.map((r) => (
              <RequestRow key={r.account} r={r} onDone={refresh} dismiss={(x) => queue.call(x)} />
            ))}
          </ul>
        )}
      </Card>

      <Card title={t("scanTitle")} hint={t("scanHint")}>
        {/* The input gets its own row (with Scan): sharing a flex-wrap row with
            the checkbox and Approve, flex-1's 0 basis let them crush it to ~30px. */}
        <div className="flex flex-col gap-sm">
          <div className="flex flex-wrap gap-sm">
            <input dir="ltr" className={`${inputCls} min-w-0 flex-1`} placeholder={tu("handleOrAddress")} value={paste} onChange={(e) => setPaste(e.target.value)} />
            <ScanButton onText={setPaste} />
          </div>
          <div className="flex flex-wrap items-center gap-md">
            <label className="flex items-center gap-xs text-xs text-foreground">
              <input type="checkbox" checked={manualIdChecked} onChange={(e) => setManualIdChecked(e.target.checked)} data-testid="manual-id-checked" /> {tg("manualKyc")}
            </label>
            <button
              className={btnCls}
              disabled={!account || !s?.live || manual.state.status === "pending"}
              onClick={approveManual}
            >
              {t("approve")}
            </button>
          </div>
        </div>
        {s && !s.live ? <p className="mt-sm text-xs text-muted" data-testid="manual-needs-invite">{tn("inviteOnly")}</p> : null}
        {target.state === "invalid" ? <p className="mt-sm text-xs text-danger">{t("badAddress")}</p> : null}
        {target.state === "notFound" ? <p className="mt-sm text-xs text-danger">{tg("handleNotFound")}</p> : null}
        {account && target.handle ? (
          <p className="mt-sm text-xs text-muted">{tg("resolvesTo")}: <span dir="ltr" className="font-mono">{short(account)}</span></p>
        ) : null}
        <TxStatus state={manual.state} />
      </Card>

      <MemberKycPanel />

      <RevokeHandle />
      {confirmed ? <BusinessDetailsCard /> : null}
    </div>
  );
}
