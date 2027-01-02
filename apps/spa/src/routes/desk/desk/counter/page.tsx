"use client";

import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { useRecipientBlocked } from "@/lib/recovery/state";
import { useState } from "react";
import { HelpLink } from "@/components/help/help-link";
import { useTranslations } from "next-intl";
import { parseAbi, parseUnits } from "viem";
import { Card, Field, Row, TxStatus, Msg, inputCls, btnCls } from "@/components/v1d-ui";
import { ScanButton } from "@/components/v1d-scan";
import { parsePayInput } from "@/lib/v1c/pay-link";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useTx, useV1 } from "@/lib/v1d/use-v1d";
import { IssuanceFeeCard } from "@/components/desk/issuance-fee";
import { CostClaimsCard } from "@/components/desk/cost-claims";
import { useSarrafState } from "@/components/v1d-ledger";
import { CertNotice } from "@/components/desk/cert-notice";
import { formatUsdt } from "@/lib/v1d/desk-math";
import { useAccount } from "wagmi";
import { CounterCashOut, DeskPayCode } from "@/components/desk/counter-cash-out";

const issueAbi = parseAbi(["function issue(address member, uint256 amount)"]);

/**
 * Counter cash-in: the customer hands over cash, the desk sends the same
 * amount of the hawala it holds to them (ReservePool.issue — to the
 * desk's own member, certified or not; a wallet cap only if the maintainer has set one).
 * Cash-out is the mirror: the customer pays the desk (its QR / @handle) and
 * takes cash; the hawala stays with the desk, to send again or redeem.
 */
export default function CounterPage() {
  const t = useTranslations("v1d");
  const tu = useTranslations("v1ui");
  const a = useV1();
  const tx = useTx();
  /** Another payment is typed: what was said about the one before no longer holds the button. */
  const edited = () => tx.state.unknown && tx.reset();
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const target = useAccountInput(to);
  const units = /^\d+(\.\d{1,6})?$/.test(amount) ? parseUnits(amount, 6) : 0n;
  const { address: desk } = useAccount();
  const held = useSarrafState().data?.held;
  const short = held !== undefined && units > held;
  const blocked = useRecipientBlocked(target.state === "found" ? target.address : null, units);

  return (
    <div className="flex flex-col gap-xl">
      <CertNotice />
      <Card title={t("counterTitle")} hint={t("counterHint")} help={<HelpLink audience="desk" article="counter" />}>
        <ScanButton onText={(txt) => { edited(); const p = parsePayInput(txt); setTo(p.to); if (p.amount) setAmount(p.amount); }} />
        <Field label={t("customerAccount")}>
          <input dir="ltr" className={inputCls} value={to} onChange={(e) => { edited(); setTo(e.target.value); }} placeholder={tu("handleOrAddress")} />
        </Field>
        {(target.state === "notFound" || target.state === "invalid") && <Msg tone="danger">{t("badAddress")}</Msg>}
        {target.state === "notYours" && <Msg tone="danger">{t("notYourMember")}</Msg>}
        <Field label={t("counterAmount")}>
          <input dir="ltr" inputMode="decimal" className={inputCls} value={amount} onChange={(e) => { edited(); setAmount(e.target.value); }} placeholder="0.00" />
        </Field>
        {held !== undefined ? <Row label={t("yourHawala")} value={<span data-testid="counter-held">{formatUsdt(held)} USDT</span>} /> : null}
        {short ? (
          <div className="mt-sm" data-testid="counter-short">
            <Msg tone="danger">{t("counterShort", { held: `\u2066${formatUsdt(held)} USDT\u2069`, amount: `\u2066${formatUsdt(units - held)} USDT\u2069` })}</Msg>
          </div>
        ) : null}
        {blocked && <RecipientBlockedNote />}
        <button type="button" className={btnCls}
          disabled={target.state !== "found" || units === 0n || short || blocked || tx.state.status === "pending" || !!tx.state.unknown}
          onClick={() => tx.send({ address: a.reservePool, abi: issueAbi, functionName: "issue", args: [target.address!, units] })}>
          {t("counterIssue")}
        </button>
        <TxStatus state={tx.state} />
      </Card>
      <IssuanceFeeCard desk={desk} />
      <CostClaimsCard desk={desk} />
      <Card title={t("counterOutTitle")}>
        <Msg>{t("counterOutHint")}</Msg>
      </Card>
      <DeskPayCode />
      <CounterCashOut />
    </div>
  );
}
