import { useTranslations } from "next-intl";
import { HandleAdmin } from "@/components/admin-handle";
import { BusinessAdmin, NewSarrafGasAdmin } from "./business";
import { EvaluateCard, FloorCard, SuspendCard } from "./desks";
import { LimitsCard } from "./limits";
import { PauseCard } from "./pause";
import { RateCard } from "./rates";
import { RecoveryKeyCard, RecoveryReview } from "./recovery";
import { SarrafCards } from "./sarrafs";
import { Group, NotYours, useRole } from "./shared";
import { SwapCard } from "./swap";

/** Every control of the maintainer. /admin shows the same ones, all open. */
export function ControlGroups({ open = false }: { open?: boolean }) {
  const t = useTranslations("maintainer.controls.group");
  return (
    <>
      <PauseCard />
      <Group title={t("sarrafs")} open={open}>
        <SuspendCard />
        <EvaluateCard />
        <SarrafCards />
        <HandleAdmin />
      </Group>
      <Group title={t("certification")} open={open}>
        <BusinessAdmin maintainer />
        <FloorCard />
        <NewSarrafGasAdmin />
      </Group>
      <Group title={t("fees")} open={open}>
        <RateCard kind="deposit" />
        <RateCard kind="redeem" />
      </Group>
      <Group title={t("limits")} open={open}>
        <LimitsCard />
      </Group>
      <Group title={t("providers")} open={open}>
        <SwapCard />
        <RecoveryKeyCard />
      </Group>
    </>
  );
}

/** The Controls tab of the maintainer app (/maintainer/controls). */
export function MaintainerControls() {
  const t = useTranslations("maintainer");
  const role = useRole();
  const title = <h2 className="font-heading text-lg font-semibold text-foreground">{t("nav.controls")}</h2>;
  if (role.loading) return title;
  const nobody = !role.isMaintainer && !role.isApprover && !role.isRecoverer;
  return (
    <>
      {title}
      {nobody ? <NotYours /> : null}
      {role.isMaintainer ? <ControlGroups /> : null}
      {!role.isMaintainer && role.isApprover ? <BusinessAdmin /> : null}
      {role.isRecoverer ? <RecoveryReview /> : null}
    </>
  );
}
