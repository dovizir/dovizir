"use client";

import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { Msg } from "@/components/v1d-ui";
import { useSarrafState } from "@/components/v1d-ledger";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { ClaimVoteNotice } from "@/components/desk/cost-claims";
import { fmt6 } from "@/lib/v1d/use-v1d";

/**
 * What a desk must know about the certification minimum: it is below the line
 * right now (SarrafRegistry.isLive: members only by invitation, no recoveries),
 * its business approval is being withdrawn, a suspension is announced or in
 * force, or a higher minimum has been announced.
 */
export function CertNotice() {
  const t = useTranslations("cert");
  const ts = useTranslations("suspend");
  const tn = useTranslations("newSarraf");
  const date = useFeeDate();
  const s = useSarrafState().data;
  const { address } = useAccount();
  if (!s) return null;
  const low = s.certified && s.supply < s.exit;
  return (
    <div className="flex flex-col gap-sm empty:hidden">
      {s.suspendedAt ? (
        <div data-testid="desk-suspension">
          <Msg tone="danger">{ts(s.suspended ? "deskNow" : "deskAnnounced", { date: date(s.suspendedAt) })} {ts("deskRecovery")}</Msg>
        </div>
      ) : null}
      {s.approvalEndsAt ? (
        <div data-testid="desk-approval-ends">
          <Msg tone="danger">{tn("approvalEnds", { date: date(s.approvalEndsAt) })}</Msg>
        </div>
      ) : null}
      {low ? (
        <div data-testid="desk-backing-low">
          <Msg tone="danger">{t("low", { amount: `⁨${fmt6(s.exit)} USDT⁩` })}</Msg>
        </div>
      ) : null}
      <ClaimVoteNotice desk={address} />
      {s.pendingFloor ? (
        <div data-testid="desk-floor-rise">
          <Msg>{t(s.certified ? "riseCertified" : "riseNewcomer", { amount: `⁨${fmt6(s.pendingFloor.floor)} USDT⁩`, date: date(s.pendingFloor.at) })}</Msg>
        </div>
      ) : null}
    </div>
  );
}
