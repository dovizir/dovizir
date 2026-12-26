"use client";

import { Link } from "react-router-dom";
import { useTranslations } from "next-intl";
import { V1cRecoveryBanner } from "@/components/v1c-recovery-banner";
import { V1leaveSponsorWarning } from "@/components/v1leave-sponsor-warning";
import { V1leaveSection } from "@/components/v1leave-section";
import { PushToggle } from "@/components/push-toggle";

export default function SecurityPage() {
  const t = useTranslations("v1c");
  const tr = useTranslations("recovery");

  return (
    <div className="flex flex-col gap-xl">
      <V1cRecoveryBanner />
      <V1leaveSponsorWarning showLink={false} />
      <h1 className="text-xl font-medium text-foreground">{t("securityTitle")}</h1>

      <Link to="/recovery" data-testid="to-recovery" className="flex flex-col gap-xs rounded-lg bg-surface p-xl shadow-card">
        <span className="text-base font-bold text-primary">{tr("title")}</span>
        <span className="text-sm text-muted">{tr("linkHint")}</span>
      </Link>

      <PushToggle />

      <V1leaveSection />
    </div>
  );
}
