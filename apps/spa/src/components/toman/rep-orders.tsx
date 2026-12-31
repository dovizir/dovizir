/**
 * The representative's large-order parts (flows 3 and 4): accept or decline a
 * part in 30 minutes, pay it into the customer's شبا with its own receipt, or
 * (flow 4) check its bank and confirm what the customer paid in.
 */
"use client";

import { useTranslations } from "next-intl";
import { Card } from "@/components/v1d-ui";
import { MyPartActions, PartLine } from "@/components/toman/order-part";
import { useOrders, type OrderView } from "@/lib/toman/api";
import { Usdt } from "@/components/toman/ui";

function who(o: OrderView, fallback: string) {
  return o.customer?.checkedName?.name ?? (o.customer?.handle ? `@${o.customer.handle}` : fallback);
}

export function RepOrders() {
  const t = useTranslations("toman.large");
  const q = useOrders(5_000);
  const mine = (q.data?.orders ?? []).filter((o) => o.role === "representative" && (o.state === "funded" || (o.doneAt ?? 0) > Date.now() / 1000 - 86_400));
  if (!mine.length) return null;
  return (
    <Card title={t("repTitle")} hint={t("repHint")}>
      <div className="flex flex-col gap-md" data-testid="rep-orders">
        {mine.map((o) => (
          <div key={o.id} className="flex flex-col gap-xs border-b border-border pb-md last:border-0" data-testid="rep-order" data-direction={o.direction}>
            <p className="text-sm font-semibold text-foreground" dir="auto">
              {o.direction === "sell" ? t("repPaysTo", { name: who(o, t("customer")) }) : t("repReceivesFrom", { name: who(o, t("customer")) })} · <Usdt value={o.usdt} />
            </p>
            {o.customer?.checkedName ? (
              <p className="text-xs text-muted">{t("checkedBy", { sarraf: o.customer.checkedName.by.name ?? "—" })}</p>
            ) : null}
            <ul className="divide-y divide-border">
              {o.parts.map((p) => (
                <PartLine key={p.idx} o={o} p={p}>
                  <MyPartActions o={o} p={p} />
                </PartLine>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Card>
  );
}
