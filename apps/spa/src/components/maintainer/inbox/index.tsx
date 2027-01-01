import { useState } from "react";
import { Link } from "react-router-dom";
import { useTranslations } from "next-intl";
import type { MaintainerDecision } from "@dovizir/sdk";
import { PushToggle } from "@/components/push-toggle";
import { Msg, btnCls, btn2Cls } from "@/components/v1d-ui";
import { InboxError, useDecisions, useInboxActions, useOnline } from "@/lib/maintainer/api";
import { sortDecisions, visibleTo, type Roles } from "@/lib/maintainer/decisions";
import { Gate, State } from "./gate";
import { Chips, Subject, useWhen, Why } from "./words";

export const decisionHref = (id: string) => `/maintainer/decision/${encodeURIComponent(id)}`;

/** The Decisions tab of the maintainer app (/maintainer). */
export function MaintainerInbox() {
  return <Gate>{(roles) => <Inbox roles={roles} />}</Gate>;
}

/** Why the list cannot be read, and the way out. With a list already on screen: a line above it. */
export function InboxTrouble({ query, online }: { query: ReturnType<typeof useDecisions>; online: boolean }) {
  const t = useTranslations("maintainer.state");
  const when = useWhen();
  const { signIn } = useInboxActions();
  const [busy, setBusy] = useState(false);
  const [declined, setDeclined] = useState(false);
  const problem = query.error instanceof InboxError ? query.error.problem : query.isError ? "unreachable" : null;
  const old = query.data ? t("old", { time: when(Math.floor(query.dataUpdatedAt / 1000)) }) : null;

  if (!online || problem === "unreachable") {
    const [title, body, id] = online
      ? [t("noServer"), t("noServerBody"), "maintainer-no-server"]
      : [t("offline"), t("offlineBody"), "maintainer-offline"];
    if (old) return <div data-testid={id}><Msg tone="danger">{title} {old}</Msg></div>;
    return (
      <State title={title} testid={id}>
        <p className="text-sm text-muted">{body}</p>
        <button type="button" className={`${btn2Cls} min-h-[44px] self-start`} disabled={query.isFetching} onClick={() => void query.refetch()}>{t("retry")}</button>
      </State>
    );
  }
  if (problem === "signin")
    return (
      <State title={t("signIn")} testid="maintainer-sign-in">
        <p className="text-sm text-muted">{t("signInBody")}</p>
        <button
          type="button"
          className={`${btnCls} min-h-[44px] self-start`}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setDeclined(false);
            await signIn().catch(() => setDeclined(true));
            setBusy(false);
          }}
        >
          {t("signInButton")}
        </button>
        {declined ? <p className="text-sm text-danger" role="status">{t("signInFailed")}</p> : null}
      </State>
    );
  // The chain let this account in and the server did not: a role that changed a moment ago.
  if (problem === "denied")
    return <State title={t("denied")} testid="maintainer-denied"><p className="text-sm text-muted">{t("deniedBody")}</p></State>;
  return null;
}

function Inbox({ roles }: { roles: Roles }) {
  const t = useTranslations("maintainer.inbox");
  const online = useOnline();
  const open = useDecisions("open", true);
  const list = open.data ? sortDecisions(visibleTo(roles, open.data.decisions)) : null;
  const signedOut = open.error instanceof InboxError && open.error.problem === "signin";
  return (
    <>
      <div>
        <h2 className="font-heading text-xl font-bold text-foreground">{t("title")}</h2>
        {!roles.maintainer ? <p className="mt-xs text-sm text-muted" data-testid="maintainer-approver-only">{t("approverOnly")}</p> : null}
      </div>
      <InboxTrouble query={open} online={online} />
      {open.isLoading && online ? <Msg>{t("loading")}</Msg> : null}
      {list && !signedOut ? (
        list.length ? (
          <ul className="flex flex-col gap-md" data-testid="maintainer-decisions">
            {list.map((d) => <Item key={d.id} d={d} now={open.data!.now} />)}
          </ul>
        ) : (
          <State title={t("none")} testid="maintainer-empty"><p className="text-sm text-muted">{t("noneBody")}</p></State>
        )
      ) : null}
      {list && !signedOut ? <Closed roles={roles} /> : null}
      <PushToggle variant="maintainer" />
    </>
  );
}

function Item({ d, now }: { d: MaintainerDecision; now: number }) {
  const t = useTranslations("maintainer");
  const n = (v: string) => d.evidence.filter((e) => e.verdict === v).length;
  const urgent = d.urgency === "urgent" && d.closedAt === null;
  return (
    <li>
      <Link
        to={decisionHref(d.id)}
        data-testid="maintainer-item"
        className={`flex flex-col gap-sm rounded-lg bg-surface p-lg shadow-card ${urgent ? "border-s-4 border-danger" : ""}`}
      >
        <Chips d={d} now={now} />
        <span className="text-base font-semibold text-foreground">{t(`kind.${d.kind}`)}</span>
        {d.subject || d.facts.name ? <span className="text-sm text-foreground"><Subject d={d} /></span> : null}
        <span className="text-sm text-muted"><Why d={d} /></span>
        {d.evidence.length ? (
          <span className="text-xs text-muted">{t("inbox.checks", { ok: String(n("ok")), problem: String(n("problem")), unknown: String(n("unknown")) })}</span>
        ) : null}
      </Link>
    </li>
  );
}

/** What the chain shows as settled; read only when opened. */
function Closed({ roles }: { roles: Roles }) {
  const t = useTranslations("maintainer.inbox");
  const tk = useTranslations("maintainer.kind");
  const [show, setShow] = useState(false);
  const closed = useDecisions("closed", show);
  const list = closed.data ? visibleTo(roles, closed.data.decisions) : [];
  return (
    <details className="rounded-lg bg-surface p-lg shadow-card" onToggle={(e) => setShow(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium text-foreground">{t("closed")}</summary>
      <div className="mt-md">
        {closed.data && !list.length ? <p className="text-sm text-muted">{t("closedNone")}</p> : null}
        {closed.isError ? <p className="text-sm text-danger">{t("closedFailed")}</p> : null}
        <ul className="divide-y divide-border">
          {list.map((d) => (
            <li key={d.id}>
              <Link to={decisionHref(d.id)} className="flex min-h-[44px] flex-wrap items-center justify-between gap-x-md py-sm text-sm">
                <span className="text-foreground">{tk(d.kind)}</span>
                <span className="text-muted"><Subject d={d} /></span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
