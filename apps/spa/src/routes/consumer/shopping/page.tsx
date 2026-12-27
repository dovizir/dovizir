/** /shopping: my online purchases; for a shop, its sales and shipping time. */
"use client";

import { useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { Card, Field, Msg, btnCls, inputCls } from "@/components/v1d-ui";
import { Amount, OrderList, ShopTxStatus } from "@/components/shop/ui";
import { useShopMe, useShopTx } from "@/lib/shop/api";

export default function ShoppingPage() {
  const t = useTranslations("shopping");
  const me = useShopMe();
  const tx = useShopTx();
  const data = me.data;
  const bought = data?.orders.filter((o) => o.role === "buyer") ?? [];
  const sold = data?.orders.filter((o) => o.role === "shop") ?? [];

  return (
    <div className="flex flex-col gap-lg">
      <header>
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <p className="mt-xs text-sm text-muted">{t("subtitle")}</p>
      </header>

      <Link to="/shopping/new" data-testid="shop-new" className={`${btnCls} text-center`}>
        {t("newOrder")}
      </Link>

      {me.isError ? <Msg tone="danger">{t("errRead")}</Msg> : null}

      {data?.owed.map((w) => (
        <Card key={w.trancheId} title={t("owedTitle")} hint={t("owedHint")}>
          <div className="flex items-center justify-between gap-md">
            <span className="font-semibold text-foreground">
              <Amount value={w.amount} />
            </span>
            <button type="button" data-testid="shop-claim" className={btnCls} onClick={() => tx.act("claim", [BigInt(w.trancheId)])}>
              {t("actClaim")}
            </button>
          </div>
        </Card>
      ))}

      {data?.shop || sold.length ? (
        <Card title={t("mySales")}>
          {data?.shop ? (
            <Field label={t("shipDays")}>
              <select
                className={inputCls}
                data-testid="shop-ship-days"
                value={data.shop.shipDays}
                onChange={(e) => tx.act("setShipDays", [Number(e.target.value)])}
              >
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <option key={d} value={d}>
                    {t("days", { days: d })}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <OrderList orders={sold} base="/shopping" empty={t("noSales")} />
        </Card>
      ) : null}

      <Card title={t("myPurchases")}>
        <OrderList orders={bought} base="/shopping" empty={me.isLoading ? t("loading") : t("noPurchases")} />
      </Card>

      <ShopTxStatus state={tx.state} />
    </div>
  );
}
