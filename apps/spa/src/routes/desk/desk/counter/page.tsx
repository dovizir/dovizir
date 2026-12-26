"use client";

import { useState } from "react";
import { HelpLink } from "@/components/help/help-link";
import { useTranslations } from "next-intl";
import { parseAbi, parseUnits } from "viem";
import { Card, Field, TxStatus, Msg, inputCls, btnCls } from "@/components/v1d-ui";
import { ScanButton } from "@/components/v1d-scan";
import { parsePayInput } from "@/lib/v1c/pay-link";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useTx, useV1 } from "@/lib/v1d/use-v1d";
import { IssuanceFeeCard, IssueCostSummary, useIssueShort } from "@/components/desk/issuance-fee";
import { useAccount } from "wagmi";
import { CounterCashOut, DeskPayCode } from "@/components/desk/counter-cash-out";

const issueAbi = parseAbi(["function issue(address member, uint256 amount)"]);

/**
 * Counter cash-in: the customer hands over cash, the desk issues the same
 * amount of its Dovizir-marked USDT to them (ReservePool.issue — needs a
 * member, the desk's free backing and its sarraf cap; a wallet cap only if
 * the maintainer has set one). Cash-out is the
 * mirror: the customer pays the desk (its QR / @handle), takes cash, and the
 * desk redeems what came back so its outstanding and cap headroom recover.
 */
export default function CounterPage() {
  const t = useTranslations("v1d");
  const tu = useTranslations("v1ui");
  const a = useV1();
  const tx = useTx();
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const target = useAccountInput(to);
  const units = /^\d+(\.\d{1,6})?$/.test(amount) ? parseUnits(amount, 6) : 0n;
  const { address: desk } = useAccount();
  const short = useIssueShort(desk, units);

  return (
    <div className="flex flex-col gap-xl">
      <Card title={t("counterTitle")} hint={t("counterHint")} help={<HelpLink audience="desk" article="counter" />}>
        <ScanButton onText={(txt) => { const p = parsePayInput(txt); setTo(p.to); if (p.amount) setAmount(p.amount); }} />
        <Field label={t("customerAccount")}>
          <input dir="ltr" className={inputCls} value={to} onChange={(e) => setTo(e.target.value)} placeholder={tu("handleOrAddress")} />
        </Field>
        {(target.state === "notFound" || target.state === "invalid") && <Msg tone="danger">{t("badAddress")}</Msg>}
        <Field label={t("counterAmount")}>
          <input dir="ltr" inputMode="decimal" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
        </Field>
        <IssueCostSummary desk={desk} amount={units} />
        <button type="button" className={btnCls}
          disabled={target.state !== "found" || units === 0n || short || tx.state.status === "pending"}
          onClick={() => tx.send({ address: a.reservePool, abi: issueAbi, functionName: "issue", args: [target.address!, units] })}>
          {t("counterIssue")}
        </button>
        <TxStatus state={tx.state} />
      </Card>
      <IssuanceFeeCard desk={desk} />
      <Card title={t("counterOutTitle")}>
        <Msg>{t("counterOutHint")}</Msg>
      </Card>
      <DeskPayCode />
      <CounterCashOut />
    </div>
  );
}
