/** /shopping: my online purchases; for a shop, its sales and shipping time. */
"use client";

import { useState } from "react";
import { formatIou, parseIou } from "@dovizir/sdk";
import { useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { Card, Field, Msg, btnCls, inputCls } from "@/components/v1d-ui";
import { Amount, OrderList, ShopTxStatus } from "@/components/shop/ui";
import { useShopMe, useShopTx } from "@/lib/shop/api";

/** Money that could not reach the wallet; a limit may only let part through. */
function Claim({ owed, onClaim }: { owed: bigint; onClaim: (amount: bigint) => void }) {
  const t = useTranslations("shopping");
  const [v, setV] = useState(() => formatIou(owed).replace(/,/g, ""));
  const amount = (() => {
    try {
      return parseIou(v);
    } catch {
      return 0n;
    }
  })();
  return (
    <Card title={t("owedTitle")} hint={t("owedHint")}>
      <div className="flex flex-col gap-sm">
        <p className="font-semibold text-foreground">
          <Amount value={owed} />
        </p>
        <Field label={t("claimAmount")}>
          <input inputMode="decimal" data-testid="shop-claim-amount" className={inputCls} value={v} onChange={(e) => setV(e.target.value)} />
        </Field>
        <button type="button" data-testid="shop-claim" className={btnCls} disabled={amount <= 0n || amount > owed} onClick={() => onClaim(amount)}>
          {t("actClaim")}
        </button>
      </div>
    </Card>
  );
}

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
        <Claim key={w.trancheId} owed={BigInt(w.amount)} onClaim={(amount) => tx.act("claim", [BigInt(w.trancheId), amount])} />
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
