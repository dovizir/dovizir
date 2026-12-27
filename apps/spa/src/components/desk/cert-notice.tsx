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
 * right now (SarrafRegistry.isLive: no new members, hand-outs or recoveries),
 * or a higher minimum has been announced.
 */
export function CertNotice() {
  const t = useTranslations("cert");
  const date = useFeeDate();
  const s = useSarrafState().data;
  const { address } = useAccount();
  if (!s) return null;
  const low = s.certified && !s.live;
  if (!s.certified && !s.pendingFloor) return null;
  return (
    <div className="flex flex-col gap-sm empty:hidden">
      {low ? (
        <div data-testid="desk-backing-low">
          <Msg tone="danger">{t("low", { amount: `⁨${fmt6(s.exit)} USDT⁩` })}</Msg>
        </div>
      ) : null}
      {s.certified ? <ClaimVoteNotice desk={address} /> : null}
      {s.pendingFloor ? (
        <div data-testid="desk-floor-rise">
          <Msg>{t(s.certified ? "riseCertified" : "riseNewcomer", { amount: `⁨${fmt6(s.pendingFloor.floor)} USDT⁩`, date: date(s.pendingFloor.at) })}</Msg>
        </div>
      ) : null}
    </div>
  );
}
