/** /shopping/new: pay a shop into escrow (one hawala transfer carries the order). */
"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAccount } from "wagmi";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { iouTokenAbi, parseIou, shopOrderData } from "@dovizir/sdk";
import { Card, Field, Msg, btnCls, inputCls } from "@/components/v1d-ui";
import { Amount, ShopTxStatus } from "@/components/shop/ui";
import { useAddresses, useIouBalance } from "@/lib/hooks";
import { useShopTarget } from "@/lib/shop/target";
import { useTx } from "@/lib/v1d/use-v1d";
import { indexer } from "@/lib/indexer";
import { sarrafLabel } from "@/lib/directory";
import { useShopNote } from "@/lib/shop/api";
import { SHOP_ESCROW_ADDRESS } from "@/lib/shop/flag";

export default function NewShopOrderPage() {
  const t = useTranslations("shopping");
  const [params] = useSearchParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const { address } = useAccount();
  const { addresses } = useAddresses();
  const note = useShopNote();
  const tx = useTx();
  const { byTranche } = useIouBalance();
  const [who, setWho] = useState(params.get("shop") ?? "");
  const [amount, setAmount] = useState("");
  const [details, setDetails] = useState("");
  const [pick, setPick] = useState(0);
  const [failed, setFailed] = useState(false);

  const { shop, notFound } = useShopTarget(who);
  const names = useQueries({
    queries: byTranche.map((tr) => ({
      queryKey: ["sarraf-profile", tr.sarraf],
      queryFn: () => indexer.sarrafProfile(tr.sarraf),
      staleTime: 5 * 60_000,
      retry: 0,
    })),
  });

  const value = (() => {
    try {
      return amount ? parseIou(amount) : 0n;
    } catch {
      return 0n;
    }
  })();
  const tranche = byTranche[pick] ?? byTranche[0];
  const enough = !!tranche && value > 0n && value <= tranche.balance;
  const self = !!shop?.self;
  const ready = !!shop?.open && !self && enough && details.trim() !== "" && tx.state.status !== "pending" && !tx.state.unknown;

  async function pay() {
    setFailed(false);
    let ref: `0x${string}`;
    try {
      ref = await note(details);
    } catch {
      setFailed(true);
      return;
    }
    const hash = await tx.send({
      address: addresses.iouToken,
      abi: iouTokenAbi,
      functionName: "safeTransferFrom",
      args: [address!, SHOP_ESCROW_ADDRESS, BigInt(tranche!.sarraf), value, shopOrderData(shop!.account!, ref, shop!.shipDays!)],
    });
    if (hash) {
      void qc.invalidateQueries({ queryKey: ["shop-me"] });
      nav("/shopping");
    }
  }

  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("newOrder")}</h1>
      <Msg>{t("protection")}</Msg>
      <Card>
        <div className="flex flex-col gap-md">
          <Field label={t("shopHandle")}>
            <input dir="ltr" autoCapitalize="none" data-testid="shop-who" className={inputCls} value={who} onChange={(e) => setWho(e.target.value)} />
          </Field>
          {notFound ? <Msg tone="danger">{t("noSuchShop")}</Msg> : null}
          {shop && !shop.open && !self ? <Msg tone="danger">{t("errNotShop")}</Msg> : null}
          {self ? <Msg tone="danger">{t("ownShop")}</Msg> : null}
          {shop?.open && !self ? <Msg tone="success">{t("shipsWithin", { days: shop.shipDays! })}</Msg> : null}
          {byTranche.length > 1 ? (
            <Field label={t("fromSarraf")}>
              <select className={inputCls} value={pick} onChange={(e) => setPick(Number(e.target.value))}>
                {byTranche.map((tr, i) => (
                  <option key={tr.sarraf} value={i}>
                    {sarrafLabel(tr.sarraf, names[i]?.data?.profile?.name)}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label={t("amount")}>
            <input inputMode="decimal" data-testid="shop-amount" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          {tranche ? (
            <p className="text-xs text-muted">
              {t("available")}: <Amount value={tranche.balance} />
            </p>
          ) : null}
          <Field label={t("details")}>
            <textarea rows={4} maxLength={2000} data-testid="shop-details" className={inputCls} value={details} onChange={(e) => setDetails(e.target.value)} />
          </Field>
          <p className="text-xs text-muted">{t("privateText")}</p>
          <button type="button" data-testid="shop-pay" className={btnCls} disabled={!ready} onClick={pay}>
            {t("pay")}
          </button>
          <ShopTxStatus state={tx.state} />
          {failed ? <p className="text-sm text-danger">{t("errGeneric")}</p> : null}
        </div>
      </Card>
    </div>
  );
}
