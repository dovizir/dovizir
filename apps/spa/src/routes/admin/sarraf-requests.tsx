"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { Card, Msg, btn2Cls } from "@/components/v1d-ui";
import { useRampSession } from "@/lib/ramp-auth";
import { deleteSarrafRequest, listSarrafRequests, markContacted } from "@/lib/ask/api";

/** What people sent through /ask: the indexer serves it to the maintainer only. */
export function SarrafRequests() {
  const t = useTranslations("askSarraf");
  const locale = useLocale();
  const { address } = useAccount();
  const session = useRampSession();
  const [failed, setFailed] = useState(false);
  const q = useQuery({
    queryKey: ["admin-sarraf-requests", address],
    enabled: !!address,
    retry: 0,
    gcTime: 0, // personal data: not kept once the tab is left
    queryFn: () => session.wrap(listSarrafRequests),
  });

  async function run(action: () => Promise<void>) {
    setFailed(false);
    try {
      await session.wrap(action);
    } catch {
      setFailed(true);
    }
    void q.refetch();
  }
  const date = (s: number) => new Date(s * 1000).toLocaleDateString(locale);

  return (
    <Card title={t("adminTitle")} hint={t("adminHint")}>
      <div className="flex flex-col gap-md">
        {q.isPending ? <p className="text-sm text-muted">{t("adminLoading")}</p> : null}
        {q.isError || failed ? <Msg tone="danger">{t("adminFailed")}</Msg> : null}
        {q.data && !q.data.accepting ? <Msg tone="danger">{t("adminOff")}</Msg> : null}
        {q.data?.requests.length === 0 ? <p className="text-sm text-muted">{t("adminEmpty")}</p> : null}
        <ul className="flex flex-col gap-md">
          {q.data?.requests.map((r) => (
            <li key={r.id} className="flex flex-col gap-xs rounded-md border border-border p-md text-sm" data-testid="sarraf-request">
              <p className="flex flex-wrap justify-between gap-x-md text-xs text-muted">
                <span>{date(r.createdAt)}</span>
                {r.contactedAt ? <span className="text-success">{t("adminContacted", { date: date(r.contactedAt) })}</span> : null}
              </p>
              {r.details ? (
                <>
                  <p className="break-words font-medium text-foreground">
                    <bdi>{r.details.sarrafName}</bdi> · <bdi>{r.details.city}</bdi>
                  </p>
                  <Contact label={t("adminSarrafContact")} value={r.details.sarrafContact} />
                  <Contact label={t("adminVisitorContact")} value={r.details.visitorContact} />
                  <p className={`font-medium ${r.details.mayTellSarraf ? "text-success" : "text-danger"}`} data-testid="may-tell">
                    {t(r.details.mayTellSarraf ? "adminMayTell" : "adminDontTell")}
                  </p>
                </>
              ) : (
                <p className="text-danger">{t("adminUnreadable")}</p>
              )}
              <div className="mt-sm flex flex-wrap gap-sm">
                <button type="button" className={btn2Cls} onClick={() => run(() => markContacted(r.id, !r.contactedAt))}>
                  {t(r.contactedAt ? "adminUnmark" : "adminMark")}
                </button>
                <button type="button" className={btn2Cls} onClick={() => window.confirm(t("adminConfirm")) && run(() => deleteSarrafRequest(r.id))}>
                  {t("adminDelete")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}

function Contact({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <p className="break-words text-foreground">
      <span className="text-muted">{label}:</span> <bdi className="break-all">{value}</bdi>
    </p>
  );
}
