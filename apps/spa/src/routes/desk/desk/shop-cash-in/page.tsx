/** /desk/shop-cash-in: which shops may take cash, their limits, and every cash-in. */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { formatIou, parseIou } from "@dovizir/sdk";
import { HelpLink } from "@/components/help/help-link";
import { ScanButton } from "@/components/v1d-scan";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { toAsciiDigits } from "@/lib/ascii-digits";
import { short } from "@/lib/v1d/use-v1d";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useCashInApi, type CashInOrder, type CashInShop } from "@/lib/cashin/api";
import { StatusChip, Usdt, useCashInErrorText } from "@/lib/cashin/ui";
import { FiatAmount } from "@/components/fiat-amount";

type Settings = Pick<CashInShop, "shop" | "enabled" | "suspended" | "dailyLimit" | "commissionBps">;

/** "0.5" → 50 basis points; null if not a percentage from 0 to 1. */
function toBps(percent: string): number | null {
  if (!/^\d?(\.\d{0,2})?$/.test(percent)) return null;
  const bps = Math.round(Number(percent || "0") * 100);
  return bps <= 100 ? bps : null;
}

function ShopForm({ save, busy }: { save: (s: Settings) => Promise<boolean>; busy: boolean }) {
  const t = useTranslations("cashin.desk");
  const [who, setWho] = useState("");
  const [limit, setLimit] = useState("500");
  const [commission, setCommission] = useState("0");
  const target = useAccountInput(who);
  const bps = toBps(commission);
  let daily = 0n;
  try {
    daily = parseIou(limit || "0");
  } catch {
    daily = 0n;
  }
  const ok = !!target.address && bps !== null && daily > 0n;

  return (
    <div className="flex flex-col gap-md" data-testid="cashin-desk-form">
      <div className="flex flex-wrap items-start gap-sm">
        <input
          dir="ltr"
          className={`${inputCls} min-w-0 flex-1`}
          value={who}
          onChange={(e) => setWho(e.target.value)}
          placeholder={t("shopHandle")}
          aria-label={t("shopHandle")}
        />
        <ScanButton onText={setWho} />
      </div>
      {target.state === "invalid" || target.state === "notFound" ? <p className="text-xs text-danger">{t("badShop")}</p> : null}
      <Field label={t("dailyLimit")}>
        <input
          dir="ltr"
          inputMode="decimal"
          className={inputCls}
          value={limit}
          onChange={(e) => {
            const v = toAsciiDigits(e.target.value);
            if (/^\d*\.?\d{0,6}$/.test(v)) setLimit(v);
          }}
          data-testid="cashin-desk-limit"
        />
      </Field>
      <Field label={t("commission")}>
        <input
          dir="ltr"
          inputMode="decimal"
          className={inputCls}
          value={commission}
          onChange={(e) => {
            const v = toAsciiDigits(e.target.value);
            if (/^\d?\.?\d{0,2}$/.test(v)) setCommission(v);
          }}
          data-testid="cashin-desk-commission"
        />
      </Field>
      {bps === null ? <p className="text-xs text-danger">{t("commissionMax")}</p> : null}
      <button
        type="button"
        className={btnCls}
        disabled={!ok || busy}
        data-testid="cashin-desk-enable"
        onClick={async () => {
          const saved = await save({
            shop: target.address!,
            enabled: true,
            suspended: false,
            dailyLimit: String(daily),
            commissionBps: bps!,
          });
          if (saved) setWho("");
        }}
      >
        {t("enable")}
      </button>
    </div>
  );
}

export default function DeskShopCashInPage() {
  const t = useTranslations("cashin.desk");
  const tc = useTranslations("cashin");
  const locale = useLocale();
  const errorText = useCashInErrorText();
  const { address } = useAccount();
  const api = useCashInApi();
  const qc = useQueryClient();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const shops = useQuery({ queryKey: ["cashin-shops", address], enabled: loaded && !!address, retry: 0, refetchInterval: (s) => (s.state.status === "error" ? false : 20_000), queryFn: api.shops });
  const orders = useQuery({
    queryKey: ["cashin-orders", "sarraf", address],
    enabled: loaded && !!address,
    retry: 0,
    refetchInterval: (s) => (s.state.status === "error" ? false : 10_000),
    queryFn: () => api.orders("sarraf"),
  });

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      await action();
      setSaved(true);
      setLoaded(true);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      await qc.invalidateQueries({ queryKey: ["cashin-shops"] });
      await qc.invalidateQueries({ queryKey: ["cashin-orders"] });
      setBusy(false);
    }
  }
  const save = (s: Settings) => run(() => api.saveShop(s));
  const settings = (s: CashInShop): Settings => ({
    shop: s.shop,
    enabled: s.enabled,
    suspended: s.suspended,
    dailyLimit: s.dailyLimit,
    commissionBps: s.commissionBps,
  });
  const release = (o: CashInOrder) => {
    if (window.confirm(t("releaseWarn"))) void run(() => api.release(o));
  };

  if (!address) return <Msg>{tc("connectFirst")}</Msg>;

  return (
    <div className="flex flex-col gap-xl">
      <Card title={t("title")} hint={t("hint")} help={<HelpLink audience="desk" article="shopCashIn" />}>
        <ShopForm save={save} busy={busy} />
        {error ? <div className="mt-sm"><Msg tone="danger">{error}</Msg></div> : null}
        {saved ? <p className="mt-sm text-xs text-success" data-testid="cashin-desk-saved">{t("saved")}</p> : null}
      </Card>

      {!loaded ? (
        // Reading takes one passkey sign-in: only when asked.
        <button type="button" className={btnCls} onClick={() => setLoaded(true)} data-testid="cashin-desk-load">
          {t("show")}
        </button>
      ) : null}

      {loaded ? (
        <Card title={t("shops")}>
          {shops.isError ? <Msg tone="danger">{errorText(shops.error)}</Msg> : null}
          {shops.data && !shops.data.shops.length ? <p className="text-sm text-muted">{t("noShops")}</p> : null}
          <ul className="divide-y divide-border">
            {shops.data?.shops.map((s) => (
              <li key={s.shop} className="flex flex-col gap-sm py-md" data-testid="cashin-desk-shop">
                <div className="flex flex-wrap items-center justify-between gap-sm">
                  <span dir="ltr" className="font-mono text-sm text-foreground">{short(s.shop)}</span>
                  <span className={`text-xs font-medium ${s.enabled && !s.suspended ? "text-success" : "text-danger"}`}>
                    {!s.enabled ? t("off") : s.suspended ? t("suspended") : t("on")}
                  </span>
                </div>
                <p className="text-xs text-muted">
                  {t("usedToday")}{" "}
                  <span dir="ltr">
                    {formatIou(BigInt(s.usedDay ?? "0"))} / {formatIou(BigInt(s.dailyLimit))} USDT
                  </span>{" "}
                  · {t("commission")}: <span dir="ltr">{(s.commissionBps / 100).toLocaleString(locale)}</span>
                </p>
                <div className="flex flex-wrap gap-sm">
                  {s.enabled ? (
                    <>
                      <button type="button" className={btn2Cls} disabled={busy} onClick={() => save({ ...settings(s), suspended: !s.suspended })}>
                        {s.suspended ? t("resume") : t("suspend")}
                      </button>
                      <button type="button" className={btn2Cls} disabled={busy} onClick={() => save({ ...settings(s), enabled: false })}>
                        {t("turnOff")}
                      </button>
                    </>
                  ) : (
                    <button type="button" className={btn2Cls} disabled={busy} onClick={() => save({ ...settings(s), enabled: true, suspended: false })}>
                      {t("turnOn")}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {loaded ? (
        <Card title={t("orders")}>
          {orders.isError ? <Msg tone="danger">{errorText(orders.error)}</Msg> : null}
          {orders.data && !orders.data.orders.length ? <p className="text-sm text-muted">{tc("none")}</p> : null}
          <ul className="divide-y divide-border">
            {orders.data?.orders.map((o) => (
              <li key={o.id} className="flex flex-col gap-xs py-md" data-testid="cashin-desk-order" data-status={o.status}>
                <div className="flex flex-wrap items-center justify-between gap-sm">
                  <span className="text-sm font-medium text-foreground">
                    <Usdt value={o.amount} /> · <FiatAmount value={o.fiatAmount} fiat={o.fiat} />
                  </span>
                  <StatusChip status={o.status} />
                </div>
                <p className="text-xs text-muted">
                  {tc("shopLabel")} <span dir="ltr" className="font-mono">{short(o.shop)}</span> · {tc("customerLabel")}{" "}
                  <span dir="ltr" className="font-mono">{o.customer ? short(o.customer) : "—"}</span> ·{" "}
                  {new Date(o.createdAt * 1000).toLocaleString(locale)}
                </p>
                {o.status === "DISPUTED" ? (
                  <div className="flex flex-col gap-sm">
                    <p className="text-xs text-danger">
                      {t(`reason.${o.disputeReason ?? "other"}`)} {o.cashAt !== null ? t("shopSaidCash") : t("cashNotRecorded")}
                    </p>
                    <button type="button" className={`${btn2Cls} self-start`} disabled={busy} onClick={() => release(o)} data-testid="cashin-release">
                      {t("release")}
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}
