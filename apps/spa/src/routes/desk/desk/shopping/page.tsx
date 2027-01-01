/** /desk/shopping: which members are online shops, and the disputes to judge. */
"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { Handle, OrderList, ShopTxStatus } from "@/components/shop/ui";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useReadContract } from "wagmi";
import { memberAbi } from "@/lib/v1d/abi";
import { useV1 } from "@/lib/v1d/use-v1d";
import { useShopMe, useShopTx } from "@/lib/shop/api";

export default function DeskShoppingPage() {
  const t = useTranslations("shopping");
  const tv = useTranslations("v1d");
  const me = useShopMe();
  const tx = useShopTx();
  const [who, setWho] = useState("");
  const target = useAccountInput(who);
  const a = useV1();
  // ShopEscrow takes only a member whose business this desk checked.
  const level = useReadContract({
    address: a.memberRegistry,
    abi: memberAbi,
    functionName: "kycLevelOf",
    args: target.address ? [target.address] : undefined,
    query: { enabled: !!target.address, refetchInterval: 10_000 },
  });
  const mine = me.data?.orders.filter((o) => o.role === "sarraf") ?? [];

  return (
    <div className="flex max-w-2xl flex-col gap-lg">
      <Card title={t("deskShops")} hint={t("deskShopsHint")}>
        <div className="flex flex-col gap-md">
          <Field label={t("shopHandle")}>
            <input dir="ltr" autoCapitalize="none" data-testid="desk-shop-who" className={inputCls} value={who} onChange={(e) => setWho(e.target.value)} />
          </Field>
          {target.state === "notFound" ? <Msg tone="danger">{t("noSuchShop")}</Msg> : null}
          {target.state === "notYours" ? <Msg tone="danger">{tv("notYourMember")}</Msg> : null}
          {target.address && level.data !== undefined && level.data !== 2 ? (
            <div data-testid="desk-shop-level"><Msg tone="danger">{t("needShopLevel")}</Msg></div>
          ) : null}
          <button
            type="button"
            data-testid="desk-shop-add"
            className={btnCls}
            disabled={!target.address || level.data !== 2 || tx.state.status === "pending"}
            onClick={async () => {
              if (await tx.act("setShop", [target.address!, true])) setWho("");
            }}
          >
            {t("addShop")}
          </button>
          <ul className="divide-y divide-border">
            {me.data?.shops.map((s) => (
              <li key={s.address} className="flex flex-wrap items-center justify-between gap-sm py-sm text-sm">
                <span className="text-foreground">
                  <Handle handle={s.handle} /> · {t("days", { days: s.shipDays })}
                </span>
                <button type="button" className={btn2Cls} onClick={() => tx.act("setShop", [s.address, false])}>
                  {t("removeShop")}
                </button>
              </li>
            ))}
          </ul>
          <ShopTxStatus state={tx.state} />
        </div>
      </Card>

      <Card title={t("toJudge")} hint={t("toJudgeHint")}>
        <OrderList orders={mine.filter((o) => o.status === "disputed")} base="/desk/shopping" empty={t("noDisputes")} />
      </Card>

      <Card title={t("shopOrders")}>
        <OrderList orders={mine.filter((o) => o.status !== "disputed")} base="/desk/shopping" empty={t("noSales")} />
      </Card>
    </div>
  );
}
