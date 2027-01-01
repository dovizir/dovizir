import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useTranslations } from "next-intl";
import { useCostTreasury } from "@/components/desk/issuance-fee";
import { DONOR_PLEDGES } from "@/lib/support/flag";
import { Group, NotYours, useRole } from "../controls/shared";
import { CharityCard, UnpaidWorkCard } from "./charity";
import { CostClaimsAdmin } from "./claims";
import { PledgeRegister } from "./pledges";
import { ReserveCard, StakeCard } from "./reserve";
import { TreasuryCard } from "./treasury";

/** Everything the maintainer does with money. /admin shows the same, all open. */
export function MoneyGroups({ open = false, pledges = false }: { open?: boolean; pledges?: boolean }) {
  const t = useTranslations("maintainer.money.group");
  // "The fee balance is low" links to #reserve. The treasury above grows when it is read, so go there again then.
  const toReserve = useLocation().hash === "#reserve";
  const ready = !!useCostTreasury().data;
  useEffect(() => {
    if (toReserve) document.getElementById("reserve")?.scrollIntoView();
  }, [toReserve, ready]);
  return (
    <>
      <TreasuryCard />
      <Group title={t("costs")} open={open}>
        <CostClaimsAdmin />
        <UnpaidWorkCard />
      </Group>
      <Group id="reserve" title={t("network")} open={open || toReserve}>
        <ReserveCard />
        <StakeCard />
      </Group>
      <Group title={t("charity")} open={open}>
        <CharityCard />
      </Group>
      {pledges && DONOR_PLEDGES ? <Group title={t("pledges")} open={open}><PledgeRegister /></Group> : null}
    </>
  );
}

/** The Money tab of the maintainer app (/maintainer/money). The figures are public; the rest is the maintainer's. */
export function MaintainerMoney() {
  const t = useTranslations("maintainer.nav");
  const role = useRole();
  return (
    <>
      <h2 className="font-heading text-lg font-semibold text-foreground">{t("money")}</h2>
      {role.isMaintainer ? <MoneyGroups pledges /> : (
        <>
          <TreasuryCard />
          {role.loading ? null : role.isGovernor ? <CharityCard /> : <NotYours />}
        </>
      )}
    </>
  );
}
