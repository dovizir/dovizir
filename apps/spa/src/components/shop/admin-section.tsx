/** Maintainer console: the appeals, and disputes no sarraf could or did judge. */
"use client";

import { useTranslations } from "next-intl";
import { SHOP_WINDOWS } from "@dovizir/sdk";
import { Card, Msg } from "@/components/v1d-ui";
import { useShopMe } from "@/lib/shop/api";
import { OrderView } from "./order-view";

export function ShopAdminSection() {
  const t = useTranslations("shopping");
  const me = useShopMe();
  const now = me.data?.now ?? 0;
  const orders =
    me.data?.orders.filter(
      (o) => o.role === "maintainer" && (o.status === "appealed" || (o.status === "disputed" && (!o.sarrafCanJudge || now >= o.since + SHOP_WINDOWS.sarraf))),
    ) ?? [];
  return (
    <Card title={t("appeals")} hint={t("appealsHint")}>
      {orders.length ? (
        <div className="flex flex-col gap-lg" data-testid="shop-appeals">
          {orders.map((o) => (
            <OrderView key={o.id} order={o} now={now} />
          ))}
        </div>
      ) : (
        <Msg>{t("noDisputes")}</Msg>
      )}
    </Card>
  );
}
