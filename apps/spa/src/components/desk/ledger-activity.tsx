"use client";

import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { Card, Row } from "@/components/v1d-ui";
import { privateGet } from "@/lib/indexer";
import type { ActivityParty } from "@/lib/hooks/use-activity";
import { useRampSession } from "@/lib/ramp-auth";
import { formatUsdt } from "@/lib/v1d/desk-math";
import { short } from "@/lib/v1d/use-v1d";

type Kind = "deposit" | "sent" | "returned" | "redeem" | "migrate-in" | "migrate-out";
export type SarrafActivity = {
  sarraf: string;
  history: { ref: string; kind: Kind; blockNumber: number; blockTime: number; counterparty?: string; party?: ActivityParty; amount: string; fee?: string }[];
  held: string;
  /** Customers and other holders; never the desk itself. Only customers and sarrafs are named. */
  circulation: { holder?: string; balance: string; member: boolean }[];
  totals: { sent: string; returned: string; redeemed: string; fees: string; issuanceFees?: string; redemptionCount: number };
};

const KIND_KEY: Record<Kind, string> = {
  deposit: "kindDeposit",
  sent: "kindSent",
  returned: "kindReturned",
  redeem: "kindRedeem",
  "migrate-in": "kindMigrateIn",
  "migrate-out": "kindMigrateOut",
};
const OUTFLOW: ReadonlySet<Kind> = new Set<Kind>(["sent", "redeem", "migrate-out"]);

const u = (v: string) => `${formatUsdt(BigInt(v))} USDT`;

export function useSarrafActivity() {
  const { address } = useAccount();
  const session = useRampSession();
  return useQuery<SarrafActivity>({
    queryKey: ["v1g2-activity", address],
    enabled: !!address,
    refetchInterval: 15_000,
    retry: 1,
    // Read session required: the ledger lists every holder's balance.
    queryFn: () => session.wrap(() => privateGet<SarrafActivity>(`/sarraf/${address}/activity`)),
  });
}

/** The other side of a transfer: the account of a customer, a sarraf or anybody the desk dealt with directly; the handle of whoever was paid by name. */
export function OtherSide({ party, address, me }: { party: ActivityParty; address?: string; me?: string }) {
  const t = useTranslations("v1g2");
  if (address) return <span dir="ltr" className="font-mono">{address === me ? t("you") : short(address)}</span>;
  const handle = "handle" in party ? party.handle : null;
  return handle ? <span dir="ltr">@{handle}</span> : <span>{t("notMember")}</span>;
}

/** Ledger additions: fees, who holds the hawala, and the history. */
export function LedgerActivity() {
  const t = useTranslations("v1g2");
  const locale = useLocale();
  const tf = useTranslations("fee");
  const { address } = useAccount();
  const q = useSarrafActivity();
  if (!address) return null;
  if (q.isError) return <Card><p className="text-sm text-muted">{t("indexerDown")}</p></Card>;
  const d = q.data;
  if (!d) return null;
  const me = address.toLowerCase();

  return (
    <>
      <Card title={t("feesTitle")} hint={t("feesExplain")}>
        <div data-testid="ledger-fees">
          <Row label={t("feesGenerated")} value={u(d.totals.fees)} />
          <Row label={t("sentTotal")} value={u(d.totals.sent)} />
          <Row label={t("returnedTotal")} value={u(d.totals.returned)} />
          {d.totals.issuanceFees && d.totals.issuanceFees !== "0" ? <Row label={tf("ledgerPaid")} value={u(d.totals.issuanceFees)} /> : null}
          <Row label={t("redeemedTotal")} value={`${u(d.totals.redeemed)} · ${d.totals.redemptionCount}×`} />
        </div>
      </Card>

      <Card title={t("circulationTitle")} hint={t("circulationHint")}>
        {d.circulation.length === 0 ? (
          <p className="text-sm text-muted">{t("circulationEmpty")}</p>
        ) : (
          <ul className="divide-y divide-border" data-testid="ledger-circulation">
            {d.circulation.map((h, i) => (
              <li key={h.holder ?? `other-${i}`} className="flex items-center justify-between gap-md py-sm text-sm">
                <span className="flex items-center gap-sm">
                  {h.holder ? <span dir="ltr" className="font-mono text-xs text-foreground">{short(h.holder)}</span> : null}
                  {!h.member ? (
                    <span className="rounded-pill bg-surface-alt px-sm text-[11px] text-muted">{t("notMember")}</span>
                  ) : null}
                </span>
                <span dir="ltr" className="font-medium text-foreground">{u(h.balance)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={t("historyTitle")}>
        {d.history.length === 0 ? (
          <p className="text-sm text-muted">{t("historyEmpty")}</p>
        ) : (
          <ul className="divide-y divide-border" data-testid="ledger-history">
            {d.history.map((h) => (
              <li key={h.ref} className="flex flex-wrap items-center justify-between gap-sm py-sm text-sm" data-kind={h.kind}>
                <span className="flex flex-col">
                  <span className="font-medium text-foreground">{t(KIND_KEY[h.kind])}</span>
                  <span className="text-[11px] text-muted">
                    {h.blockTime ? new Date(h.blockTime * 1000).toLocaleString(locale) : `#${h.blockNumber}`}
                    {h.party ? " · " : null}
                    {h.party ? <OtherSide party={h.party} address={h.counterparty} me={me} /> : null}
                  </span>
                </span>
                <span className="flex flex-col items-end">
                  <span dir="ltr" className={`font-medium ${OUTFLOW.has(h.kind) ? "text-danger" : "text-foreground"}`}>
                    {OUTFLOW.has(h.kind) ? "−" : "+"}
                    {u(h.amount)}
                  </span>
                  {h.fee ? (
                    <span dir="ltr" className="text-[11px] text-muted">{t("feeShort")} {u(h.fee)}</span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
