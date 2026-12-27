"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { Card, Msg, Row, btn2Cls } from "@/components/v1d-ui";
import { useRampSession } from "@/lib/ramp-auth";
import { deletePledge, listPledges } from "@/lib/support/api";

/** The private donor register: the indexer serves it to the maintainer only. */
export function PledgeRegister() {
  const t = useTranslations("support");
  const locale = useLocale();
  const { address } = useAccount();
  const session = useRampSession();
  const [failed, setFailed] = useState(false);
  const q = useQuery({
    queryKey: ["admin-pledges", address],
    enabled: !!address,
    retry: 0,
    queryFn: () => session.wrap(listPledges),
  });

  async function remove(id: number) {
    if (!window.confirm(t("adminConfirm"))) return;
    setFailed(false);
    try {
      await session.wrap(() => deletePledge(id));
    } catch {
      setFailed(true);
    }
    void q.refetch();
  }

  return (
    <Card title={t("adminTitle")} hint={t("adminHint")}>
      {q.isPending ? <p className="text-sm text-muted">{t("adminLoading")}</p> : null}
      {q.isError || failed ? <Msg tone="danger">{t("adminFailed")}</Msg> : null}
      {q.data ? <Row label={t("adminTotal")} value={`$${q.data.totalUsd.toLocaleString("en-US")}`} /> : null}
      {q.data?.pledges.length === 0 ? <p className="text-sm text-muted">{t("adminEmpty")}</p> : null}
      <ul className="flex flex-col gap-md">
        {q.data?.pledges.map((p) => (
          <li key={p.id} className="rounded-md border border-border p-md text-sm" data-testid="pledge-row">
            <Row label={new Date(p.createdAt * 1000).toLocaleDateString(locale)} value={`$${p.amountUsd.toLocaleString("en-US")}`} />
            {p.name ? <p dir="auto" className="break-words font-medium text-foreground">{p.name}</p> : null}
            <p dir="ltr" className="break-all text-muted">{p.email}</p>
            {p.note ? <p dir="auto" className="mt-xs whitespace-pre-wrap break-words text-foreground">{p.note}</p> : null}
            <button type="button" className={`${btn2Cls} mt-sm`} onClick={() => remove(p.id)}>
              {t("adminDelete")}
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
