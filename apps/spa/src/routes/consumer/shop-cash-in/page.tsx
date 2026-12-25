/**
 * /shop-cash-in: the customer's side (limits, scan the shop's code, my
 * cash-ins) and, for a shop its sarraf switched on, the counter to start one.
 */
import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { cashInFiatAmount, parseIou } from "@dovizir/sdk";
import { AmountField } from "@/components/amount-field";
import { HelpLink } from "@/components/help/help-link";
import { V1cScanner } from "@/components/v1c-scanner";
import { Card, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useCashInApi, type CashInMe, type CashInOrder } from "@/lib/cashin/api";
import { orderIdFrom } from "@/lib/cashin/link";
import { StatusChip, Usdt, useCashInErrorText } from "@/lib/cashin/ui";
import { FiatAmount } from "@/components/fiat-amount";

function OrderList({ orders, empty }: { orders: CashInOrder[] | undefined; empty: string }) {
  const locale = useLocale();
  if (!orders?.length) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <ul className="divide-y divide-border">
      {orders.map((o) => (
        <li key={o.id}>
          <Link to={`/shop-cash-in/${o.id}`} className="flex flex-wrap items-center justify-between gap-sm py-md">
            <span className="min-w-0">
              <span className="block text-sm font-medium text-foreground">
                <Usdt value={o.amount} /> · <FiatAmount value={o.fiatAmount} fiat={o.fiat} />
              </span>
              <span className="block text-xs text-muted">{new Date(o.createdAt * 1000).toLocaleString(locale)}</span>
            </span>
            <StatusChip status={o.status} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** The shop's counter: an amount, then either scan the customer or show a code. */
function ShopCounter({ shop, perSale }: { shop: NonNullable<CashInMe["shop"]>; perSale: string }) {
  const t = useTranslations("cashin");
  const errorText = useCashInErrorText();
  const api = useCashInApi();
  const nav = useNavigate();
  const [amount, setAmount] = useState("");
  const [who, setWho] = useState("");
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const target = useAccountInput(who, { addresses: false });

  let value = 0n;
  try {
    value = amount ? parseIou(amount) : 0n;
  } catch {
    value = 0n;
  }
  const due = value > 0n && shop.sellRate ? cashInFiatAmount(value, shop.sellRate, shop.commissionBps) : null;
  const left = BigInt(shop.dailyLimit) - BigInt(shop.usedDay);
  const overSale = value > BigInt(perSale);
  const overDay = value > 0n && value > left;
  const ready = !busy && !shop.suspended && value > 0n && due !== null && !overSale && !overDay;

  const onScan = useCallback((text: string) => {
    setWho(text);
    setScanning(false);
  }, []);

  async function start(customer?: string) {
    setBusy(true);
    setError("");
    try {
      const o = await api.create(value, customer);
      nav(`/shop-cash-in/${o.id}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={t("shop.title")} help={<HelpLink audience="customer" article="shopCashIn" />}>
      <div className="flex flex-col gap-md" data-testid="cashin-counter">
        {shop.suspended ? <Msg tone="danger">{t("error.suspended")}</Msg> : null}
        <p className="text-xs text-muted">
          {t("shop.leftToday")} <Usdt value={String(left > 0n ? left : 0n)} />
        </p>
        <AmountField value={amount} onChange={setAmount} id="cashin-amount" />
        {!shop.sellRate ? <Msg tone="danger">{t("error.no-rate")}</Msg> : null}
        {overSale ? <p className="text-xs text-danger">{t("error.per-sale")}</p> : null}
        {!overSale && overDay ? <p className="text-xs text-danger">{t("error.shop-day")}</p> : null}
        {due !== null && !overSale && !overDay ? (
          <p className="flex flex-wrap justify-between gap-sm text-sm" data-testid="cashin-preview">
            <span className="text-muted">{t("shop.youTake")}</span>
            <span className="font-bold text-foreground">
              <FiatAmount value={due} fiat="IRR" />
            </span>
          </p>
        ) : null}

        <p className="text-sm font-semibold text-foreground">{t("shop.scanCustomer")}</p>
        {scanning ? (
          <V1cScanner onResult={onScan} onClose={() => setScanning(false)} />
        ) : (
          <button type="button" className={btn2Cls} onClick={() => setScanning(true)}>
            {t("shop.scan")}
          </button>
        )}
        <input
          dir="ltr"
          className={inputCls}
          value={who}
          onChange={(e) => setWho(e.target.value)}
          placeholder={t("shop.handle")}
          aria-label={t("shop.handle")}
        />
        {target.state === "notFound" || target.state === "invalid" || target.state === "unavailable" ? (
          <p className="text-xs text-danger">{t("shop.badCustomer")}</p>
        ) : null}
        <button
          type="button"
          className={btnCls}
          disabled={!ready || !target.address}
          onClick={() => start(target.address)}
          data-testid="cashin-create"
        >
          {t("shop.create")}
        </button>
        <button type="button" className={btn2Cls} disabled={!ready} onClick={() => start()} data-testid="cashin-create-open">
          {t("shop.showCode")}
        </button>
        {error ? <Msg tone="danger">{error}</Msg> : null}
      </div>
    </Card>
  );
}

export default function ShopCashInPage() {
  const t = useTranslations("cashin");
  const errorText = useCashInErrorText();
  const { address } = useAccount();
  const api = useCashInApi();
  const nav = useNavigate();
  const [scanning, setScanning] = useState(false);

  const me = useQuery({ queryKey: ["cashin-me", address], enabled: !!address, retry: 0, refetchInterval: (s) => (s.state.status === "error" ? false : 15_000), queryFn: api.me });
  const mine = useQuery({
    queryKey: ["cashin-orders", "customer", address],
    enabled: !!me.data,
    refetchInterval: (s) => (s.state.status === "error" ? false : 5_000),
    queryFn: () => api.orders("customer"),
  });
  const sales = useQuery({
    queryKey: ["cashin-orders", "shop", address],
    enabled: !!me.data,
    refetchInterval: (s) => (s.state.status === "error" ? false : 5_000),
    queryFn: () => api.orders("shop"),
  });

  const onScan = useCallback(
    (text: string) => {
      const id = orderIdFrom(text);
      setScanning(false);
      if (id) nav(`/shop-cash-in/${id}`);
    },
    [nav],
  );

  if (!address) return <Msg>{t("connectFirst")}</Msg>;
  if (me.isError)
    return (
      <div className="flex flex-col gap-md">
        <Msg tone="danger">{errorText(me.error)}</Msg>
        <button type="button" className={btn2Cls} onClick={() => me.refetch()}>
          {t("retry")}
        </button>
      </div>
    );
  if (!me.data) return <Msg>{t("loading")}</Msg>;

  const { limits, customer, shop } = me.data;
  const left = (cap: string, used: string) => {
    const v = BigInt(cap) - BigInt(used);
    return String(v > 0n ? v : 0n);
  };

  return (
    <div className="flex flex-col gap-xl">
      <div className="flex items-start justify-between gap-md">
        <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
        <HelpLink audience="customer" article="shopCashIn" />
      </div>

      {shop ? <ShopCounter shop={shop} perSale={limits.perSale} /> : null}
      {shop ? (
        <Card title={t("shop.sales")}>
          <OrderList orders={sales.data?.orders} empty={t("none")} />
        </Card>
      ) : null}

      <Card title={t("customer.title")}>
        <div className="flex flex-col gap-md">
          <Msg>{t("honest")}</Msg>
          <dl className="text-sm" data-testid="cashin-limits">
            {(
              [
                ["perSale", limits.perSale],
                ["leftDay", left(limits.customerDay, customer.usedDay)],
                ["leftMonth", left(limits.customerMonth, customer.usedMonth)],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="flex flex-wrap justify-between gap-sm py-xs">
                <dt className="text-muted">{t(`customer.${k}`)}</dt>
                <dd className="font-medium text-foreground">
                  <Usdt value={v} />
                </dd>
              </div>
            ))}
          </dl>
          {scanning ? (
            <V1cScanner onResult={onScan} onClose={() => setScanning(false)} />
          ) : (
            <button type="button" className={btnCls} onClick={() => setScanning(true)}>
              {t("customer.scanShop")}
            </button>
          )}
          <p className="text-xs text-muted">
            {t("customer.orShow")}{" "}
            <Link to="/receive" className="font-medium text-primary">
              {t("customer.myCode")}
            </Link>
          </p>
        </div>
      </Card>

      <Card title={t("customer.mine")}>
        <OrderList orders={mine.data?.orders} empty={t("none")} />
      </Card>
    </div>
  );
}
