import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import type { MaintainerDecision, MaintainerEvidence } from "@dovizir/sdk";
import { Card, Msg, btn2Cls } from "@/components/v1d-ui";
import { OrderHistory } from "@/components/shop/order-view";
import { useShopMe } from "@/lib/shop/api";
import { useDecisions, useInboxActions, useOnline } from "@/lib/maintainer/api";
import { actionsFor } from "@/lib/maintainer/actions";
import { canAcknowledge, canSign, evidenceLink, isBusiness, plainText, visibleTo, type Roles } from "@/lib/maintainer/decisions";
import { ActionButtons } from "./actions";
import { Gate, State } from "./gate";
import { InboxTrouble } from "./index";
import { Chips, Subject, useWhen, Why } from "./words";

/** One decision with its evidence and its buttons (/maintainer/decision/:id). */
export function DecisionPage() {
  const t = useTranslations("maintainer.detail");
  const { id = "" } = useParams();
  return (
    <>
      <Link to="/maintainer" className="tap-link self-start text-sm font-medium text-primary">
        <span aria-hidden className="inline-block rtl:-scale-x-100">←</span> {t("back")}
      </Link>
      <Gate key={id}>{(roles) => <Decision id={id} roles={roles} />}</Gate>
    </>
  );
}

function Decision({ id, roles }: { id: string; roles: Roles }) {
  const t = useTranslations("maintainer.detail");
  const online = useOnline();
  const { address } = useAccount();
  const open = useDecisions("open", true);
  const inOpen = open.data ? visibleTo(roles, open.data.decisions).find((d) => d.id === id) : undefined;
  // Settled while it was being read: the closed list still has it.
  const closed = useDecisions("closed", !!open.data && !inOpen);
  const d = inOpen ?? (closed.data ? visibleTo(roles, closed.data.decisions).find((x) => x.id === id) : undefined);
  const now = open.data?.now ?? 0;

  return (
    <>
      <InboxTrouble query={open} online={online} />
      {open.isLoading || (closed.isLoading && !d) ? <Msg>{t("loading")}</Msg> : null}
      {open.data && !d && closed.isFetched ? (
        <State title={t("gone")} testid="maintainer-gone"><p className="text-sm text-muted">{t("goneBody")}</p></State>
      ) : null}
      {d ? (
        <>
          <Head d={d} now={now} />
          <Evidence d={d} />
          {d.kind === "order-appeal" && roles.maintainer ? <OrderTexts id={d.ref} /> : null}
          {d.closedAt === null ? <Decide key={address} d={d} roles={roles} online={online} /> : null}
        </>
      ) : null}
    </>
  );
}

function Head({ d, now }: { d: MaintainerDecision; now: number }) {
  const t = useTranslations("maintainer");
  const when = useWhen();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Card>
      <div className="flex flex-col gap-sm" data-testid="maintainer-decision">
        <Chips d={d} now={now} />
        <h2 className="text-lg font-semibold text-foreground">{t(`kind.${d.kind}`)}</h2>
        <p className="text-sm text-foreground"><Why d={d} /></p>
        {d.subject ? (
          <div className="rounded-md bg-surface-alt p-md text-sm">
            <p className="text-muted">{t(d.kind === "order-appeal" ? "detail.shop" : "detail.account")}</p>
            {d.facts.name ? <p className="font-medium text-foreground"><Subject d={d} /></p> : null}
            <p dir="ltr" className="break-all font-mono text-xs text-foreground rtl:text-right">{d.subject}</p>
            <button
              type="button"
              className="tap-link text-sm font-medium text-primary"
              onClick={() => void navigator.clipboard?.writeText(d.subject!).then(() => setCopied(true), () => {})}
            >
              {t(copied ? "detail.copied" : "detail.copy")}
            </button>
          </div>
        ) : null}
        {d.dueAt !== null && d.closedAt === null ? (
          <p className="text-sm text-muted">
            {t("detail.deadline", { date: when(d.dueAt) })}{" "}
            {d.kind === "order-appeal" ? t(d.facts.stage === "unjudged" ? "detail.silentRefund" : "detail.silentRuling") : null}
          </p>
        ) : null}
        {d.closedAt !== null ? <Msg tone="success">{t("detail.closedAt", { date: when(d.closedAt) })}</Msg> : null}
      </div>
    </Card>
  );
}

const CHECKS = [
  "details-given", "website-live", "website-prices", "website-history", "price-history", "domain-age",
  "telegram-history", "telegram-prices", "instagram-public", "phone", "address", "account-shown",
] as const;
const VERDICT = { ok: ["✓", "text-success"], problem: ["!", "text-danger"], unknown: ["?", "text-muted"] } as const;

function Evidence({ d }: { d: MaintainerDecision }) {
  const t = useTranslations("maintainer.evidence");
  if (!d.evidence.length) return isBusiness(d.kind) ? <Card title={t("title")}><p className="text-sm text-muted">{t("none")}</p></Card> : null;
  // Problems first: they are what a decision turns on.
  const order = { problem: 0, unknown: 1, ok: 2 };
  const list = [...d.evidence].sort((a, b) => (order[a.verdict] ?? 1) - (order[b.verdict] ?? 1));
  return (
    <Card title={t("title")} hint={t("hint")}>
      <ul className="flex flex-col divide-y divide-border" data-testid="maintainer-evidence">
        {list.map((e, i) => <Finding key={`${e.check}:${i}`} e={e} />)}
      </ul>
      {d.recommendation ? <p className="mt-md rounded-md bg-surface-alt p-md text-sm text-foreground">{t(`suggests.${d.recommendation}`)}</p> : null}
    </Card>
  );
}

/** What a program read on somebody else's page: shown as text, never as markup. */
function Finding({ e }: { e: MaintainerEvidence }) {
  const t = useTranslations("maintainer.evidence");
  const when = useWhen();
  const check = CHECKS.find((c) => c === e.check);
  const verdict = e.verdict in VERDICT ? e.verdict : "unknown";
  const [sign, tone] = VERDICT[verdict];
  const link = evidenceLink(e.url);
  return (
    <li className="flex gap-md py-md text-sm">
      <span aria-hidden className={`w-4 shrink-0 text-center font-bold ${tone}`}>{sign}</span>
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">
          {check ? t(`check.${check}`) : <bdi dir="ltr">{plainText(e.check, 40)}</bdi>}: <span className={tone}>{t(`verdict.${verdict}`)}</span>
        </p>
        <p dir="auto" className="mt-xs break-words text-muted">{plainText(e.found)}</p>
        <p className="mt-xs text-xs text-muted">{t("checkedAt", { date: when(e.checkedAt) })}</p>
        {link ? (
          <a href={link.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="tap-link break-all text-sm text-primary underline">
            {t("open")} <bdi dir="ltr">{link.host}</bdi>
          </a>
        ) : null}
      </div>
    </li>
  );
}

/** What the buyer, the shop and the sarraf wrote: kept off the decision itself, read with the same session. */
function OrderTexts({ id }: { id: string }) {
  const t = useTranslations("maintainer.detail");
  const me = useShopMe();
  const order = me.data?.orders.find((o) => o.role === "maintainer" && String(o.id) === id);
  if (me.isLoading) return <Msg>{t("loading")}</Msg>;
  if (!order) return <Msg tone="danger">{t("noTexts")}</Msg>;
  return (
    <>
      {order.details ? (
        <Card title={t("orderText")}><p dir="auto" className="whitespace-pre-wrap break-words text-sm text-foreground">{order.details}</p></Card>
      ) : null}
      <OrderHistory order={order} />
    </>
  );
}

/** The buttons of whoever decides this kind, or who that is. */
function Decide({ d, roles, online }: { d: MaintainerDecision; roles: Roles; online: boolean }) {
  const t = useTranslations("maintainer.detail");
  const { acknowledge } = useInboxActions();
  const [ack, setAck] = useState<"idle" | "busy" | "failed">("idle");
  const signs = canSign(roles, d.kind);
  const hint =
    d.kind === "business-check" ? "noApproval"
    : d.kind === "gas-low" ? "topUp"
    : d.kind === "health" ? "healthDo"
    : d.kind === "suspicious" ? "suspiciousDo"
    : d.kind === "cost-claim" && d.facts.state === "voted-down" ? "rejectedDo"
    : null;
  return (
    <Card title={t("decide")}>
      <div className="flex flex-col gap-md" data-testid="maintainer-decide">
        {!signs ? <Msg>{t(roles.approverNamed ? "approverSigns" : "noApprover")}</Msg> : null}
        {hint && (signs || d.kind !== "business-check") ? <p className="text-sm text-muted">{t(hint)}</p> : null}
        {d.kind === "health" ? <Link to="/maintainer/health" className="tap-link text-sm font-medium text-primary">{t("toHealth")}</Link> : null}
        {d.kind === "suspicious" ? <Link to="/maintainer/controls" className="tap-link text-sm font-medium text-primary">{t("toControls")}</Link> : null}
        {signs && actionsFor(d).length ? <ActionButtons d={d} online={online} /> : null}
        {d.acknowledgedAt ? (
          <p className="text-sm text-muted" data-testid="maintainer-seen">{t("acknowledged")}</p>
        ) : canAcknowledge(roles, d.kind) ? (
          <div className="border-t border-border pt-md">
            <button
              type="button"
              data-testid="maintainer-ack"
              className={`${btn2Cls} min-h-[44px]`}
              disabled={ack === "busy" || !online}
              onClick={() => {
                setAck("busy");
                acknowledge(d.id).then(() => setAck("idle"), () => setAck("failed"));
              }}
            >
              {t("ack")}
            </button>
            <p className="mt-xs text-xs text-muted">{t("ackHint")}</p>
            {ack === "failed" ? <p className="mt-xs text-sm text-danger" role="status">{t("ackFailed")}</p> : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}
