import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import type { MaintainerDecision } from "@dovizir/sdk";
import { Card, Msg, btn2Cls } from "@/components/v1d-ui";
import { OrderHistory } from "@/components/shop/order-view";
import { useShopMe } from "@/lib/shop/api";
import { useDecisions, useInboxActions, useOnline } from "@/lib/maintainer/api";
import { actionsFor } from "@/lib/maintainer/actions";
import { useGiven, type Given } from "@/lib/maintainer/given";
import { canAcknowledge, canSign, isBusiness, isReserve, known, PAYERS, visibleTo, type Roles } from "@/lib/maintainer/decisions";
import { ActionButtons } from "./actions";
import { Evidence } from "./evidence";
import { AskForChange, GivenCard } from "./given";
import { Gate, State } from "./gate";
import { InboxTrouble } from "./index";
import { Chips, Subject, Title, useWhen, Why } from "./words";

/** One decision with its evidence and its buttons (/maintainer/decision/:id). */
export function DecisionPage() {
  const t = useTranslations("maintainer.detail");
  const { id = "" } = useParams();
  return (
    <>
      <Link to="/maintainer" className="tap-link gap-xs self-start text-sm font-medium text-primary">
        <span aria-hidden className="inline-block rtl:-scale-x-100">←</span>
        {t("back")}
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
  const found = inOpen ?? (closed.data ? visibleTo(roles, closed.data.decisions).find((x) => x.id === id) : undefined);
  // While the closed list is on its way the page stays as it is, with whatever was just said on it.
  const [shown, setShown] = useState(found);
  useEffect(() => { if (found) setShown(found); }, [found]);
  const d = found ?? (closed.isFetching ? shown : undefined);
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
          {isBusiness(d.kind) ? (
            <Business key={`${d.id}:${address}`} d={d} roles={roles} online={online} others={open.data ? visibleTo(roles, open.data.decisions) : []} />
          ) : (
            <Evidence d={d} />
          )}
          {d.kind === "order-appeal" && roles.maintainer ? <OrderTexts d={d} /> : null}
          {d.closedAt === null && !isBusiness(d.kind) ? <Decide key={address} d={d} roles={roles} online={online} /> : null}
        </>
      ) : null}
    </>
  );
}

/** A business check: what was given, what was found, and the decision, bound to the version it is about. */
function Business({ d, roles, online, others }: { d: MaintainerDecision; roles: Roles; online: boolean; others: MaintainerDecision[] }) {
  // Stays on the page if this check closes meanwhile; one that was settled before shows no private details.
  const [wasOpen] = useState(d.closedAt === null);
  const [late, setLate] = useState(false);
  // A check can close while the wallet waits: what becomes of the signature still has to be said.
  const [signing, setSigning] = useState(false);
  const given = useGiven(d, wasOpen);
  const next = others.find((x) => isBusiness(x.kind) && x.id !== d.id && x.subject?.toLowerCase() === d.subject?.toLowerCase());
  // The wallet may have waited for minutes: the chain cannot know which details were approved.
  const onApproved = () => void given.readVersion().then((v) => setLate(v !== given.about), () => {});
  return (
    <>
      {wasOpen ? <GivenCard given={given} late={late} next={next && `/maintainer/decision/${encodeURIComponent(next.id)}`} /> : null}
      <Evidence d={d} />
      {d.closedAt === null || signing ? <Decide d={d} roles={roles} online={online} given={given} onSigning={() => setSigning(true)} onApproved={onApproved} /> : null}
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
        <h2 className="text-lg font-semibold text-foreground"><Title d={d} /></h2>
        <p className="text-sm text-foreground"><Why d={d} /></p>
        {d.subject && !isReserve(d) ? (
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

/** What the buyer, the shop and the sarraf wrote: kept off the decision itself, read with the same session. */
function OrderTexts({ d }: { d: MaintainerDecision }) {
  const t = useTranslations("maintainer.detail");
  const me = useShopMe();
  const order = me.data?.orders.find((o) => String(o.id) === d.ref);
  if (me.isLoading) return <Msg>{t("loading")}</Msg>;
  // The warning is for whoever is about to rule, not for an order already settled.
  if (!order) return d.closedAt === null ? <Msg tone="danger">{t("noTexts")}</Msg> : null;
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
function Decide({ d, roles, online, given, onSigning, onApproved }: { d: MaintainerDecision; roles: Roles; online: boolean; given?: Given; onSigning?: () => void; onApproved?: () => void }) {
  const t = useTranslations("maintainer.detail");
  const { acknowledge } = useInboxActions();
  const [ack, setAck] = useState<"idle" | "busy" | "failed">("idle");
  const signs = canSign(roles, d.kind);
  const hint =
    d.kind === "business-check" ? "noApproval"
    : isReserve(d) ? "addReserve"
    : d.kind === "gas-low" && known(PAYERS, d.ref) ? "topUp"
    : d.kind === "health" ? (d.ref === "alerts" ? "alertsDo" : "healthDo")
    : d.kind === "suspicious" ? "suspiciousDo"
    : d.kind === "cost-claim" && d.facts.state === "voted-down" ? "rejectedDo"
    : null;
  return (
    <Card title={t("decide")}>
      <div className="flex flex-col gap-md" data-testid="maintainer-decide">
        {!signs ? <Msg>{t(roles.approverNamed ? "approverSigns" : "noApprover")}</Msg> : null}
        {hint && d.closedAt === null && (signs || d.kind !== "business-check") ? <p className="text-sm text-muted">{t(hint)}</p> : null}
        {isReserve(d) ? <Link to="/maintainer/money#reserve" className="tap-link text-sm font-medium text-primary">{t("toMoney")}</Link> : null}
        {d.kind === "health" ? <Link to="/maintainer/health" className="tap-link text-sm font-medium text-primary">{t("toHealth")}</Link> : null}
        {d.kind === "suspicious" ? <Link to="/maintainer/controls" className="tap-link text-sm font-medium text-primary">{t("toControls")}</Link> : null}
        {signs && actionsFor(d).length ? <ActionButtons d={d} online={online} given={given} onSigning={onSigning} onApproved={onApproved} /> : null}
        {given && d.closedAt === null && canAcknowledge(roles, d.kind) ? (
          // It is the sarraf's turn now: no more alerts about this version.
          <AskForChange given={given} online={online} onAsked={() => void acknowledge(d.id).catch(() => {})} />
        ) : null}
        {d.acknowledgedAt ? (
          <p className="text-sm text-muted" data-testid="maintainer-seen">{t("acknowledged")}</p>
        ) : canAcknowledge(roles, d.kind) && d.closedAt === null ? (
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
