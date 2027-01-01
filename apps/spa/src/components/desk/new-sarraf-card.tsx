import { useTranslations } from "next-intl";
import { getChain } from "@dovizir/sdk";
import { Card, Msg } from "@/components/v1d-ui";
import { useSarrafState } from "@/components/v1d-ledger";
import { fmt6 } from "@/lib/v1d/use-v1d";
import { coins, gasNeeded, newSarrafNeeds } from "@/lib/v1d/new-sarraf";

/** A desk without a live certification: it can add customers, and what it still needs. */
export function NewSarrafCard() {
  const t = useTranslations("newSarraf");
  const s = useSarrafState().data;
  if (!s || s.live || s.suspended) return null;
  const n = s.newcomer;
  const needs = newSarrafNeeds(n);
  const coin = getChain().nativeCurrency.symbol;
  const ltr = (x: string) => `\u2068${x}\u2069`;
  return (
    <Card title={t("deskTitle")} hint={t("deskBody")}>
      <div className="flex flex-col gap-sm empty:hidden" data-testid="new-sarraf-needs">
        {needs.includes("usdt") ? <Msg>{t("needUsdt", { amount: ltr(`${fmt6(n.minBacking)} USDT`) })}</Msg> : null}
        {needs.includes("gas") ? (
          <Msg>{t("needGas", { need: ltr(`${coins(gasNeeded(n), true)} ${coin}`), have: ltr(`${coins(n.tank, false)} ${coin}`) })}</Msg>
        ) : null}
      </div>
    </Card>
  );
}
