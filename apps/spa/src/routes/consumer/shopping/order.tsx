/** /shopping/:id for the buyer and the shop; /desk/shopping/:id for the sarraf. */
"use client";

import { useTranslations } from "next-intl";
import { Link, useLocation, useParams } from "react-router-dom";
import { Msg } from "@/components/v1d-ui";
import { OrderView } from "@/components/shop/order-view";
import { useShopMe } from "@/lib/shop/api";

export default function ShopOrderPage() {
  const t = useTranslations("shopping");
  const { id } = useParams();
  const { pathname } = useLocation();
  const me = useShopMe();
  const order = me.data?.orders.find((o) => o.id === Number(id));
  return (
    <div className="flex max-w-2xl flex-col gap-lg">
      <Link to={pathname.startsWith("/desk") ? "/desk/shopping" : "/shopping"} className="tap-link text-sm font-medium text-primary">
        {t("back")}
      </Link>
      {order ? <OrderView order={order} now={me.data!.now} /> : <Msg>{me.isError ? t("errRead") : me.data ? t("notFound") : t("loading")}</Msg>}
    </div>
  );
}
