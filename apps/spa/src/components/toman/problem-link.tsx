"use client";

import { useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { btn2Cls } from "@/components/v1d-ui";
import { disputeLink, type PartState } from "@/lib/toman/api";

/**
 * "There is a problem" (a part marked sent, or one silence `counted` and not
 * paid out yet: open a dispute) or "Open the dispute" (one in dispute), from a
 * deal's own screen. `of`: the deal's part count, to name the part when there
 * are several.
 */
export function ProblemLink({
  dealId,
  partId,
  state,
  counted = false,
  of = 1,
  desk = false,
}: {
  dealId: string;
  partId: number;
  state: PartState | undefined;
  counted?: boolean;
  of?: number;
  desk?: boolean;
}) {
  const t = useTranslations("toman.dispute");
  const open = state === "sent" || counted;
  if (!open && state !== "disputed" && state !== "undecided") return null;
  const label = open ? t("problem") : t("openDispute");
  return (
    <Link to={disputeLink(dealId, partId, desk)} className={`${btn2Cls} text-center`} data-testid="problem-link" data-deal={dealId} data-part={partId} data-state={state}>
      {of > 1 ? `${label} · ${t("partN", { n: partId + 1 })}` : label}
    </Link>
  );
}
