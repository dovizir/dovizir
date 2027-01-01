import { useEffect, useRef, useState, type FormEvent, type InputHTMLAttributes } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { BUSINESS_MAX, type BusinessDetails, type BusinessDetailsReply, type BusinessField, type BusinessProblem } from "@dovizir/sdk";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { useFeeDate } from "@/components/desk/issuance-fee";
import { BUSINESS_FIELDS, BusinessError, readBusiness, sendProblem, typedFrom, yearFor } from "@/lib/v1d/business";
import { useBusinessDetails } from "@/lib/v1d/use-business";

const ltr = (s: string) => `\u2066${s}\u2069`;
const hintCls = "text-xs text-muted";
const dangerCls = "rounded-md border border-danger px-lg py-sm text-sm font-medium text-danger disabled:opacity-50";
const PAGES: BusinessProblem[] = ["website", "telegram", "instagram"];
const CHIP = {
  none: "bg-surface-alt text-muted",
  waiting: "bg-primary/10 text-primary",
  checking: "bg-primary/10 text-primary",
  approved: "bg-success/10 text-success",
  change: "bg-warning/20 text-warning-ink",
};

type Send = (details: BusinessDetails | null) => Promise<void>;

/** One signed request at a time, and why it was not stored. */
function useSend(send: Send) {
  const t = useTranslations("business.sendFailed");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof sendProblem> | null>(null);
  async function go(details: BusinessDetails | null): Promise<BusinessProblem[] | "sent" | "failed"> {
    setBusy(true);
    setProblem(null);
    try {
      await send(details);
      return "sent";
    } catch (e) {
      if (e instanceof BusinessError && e.fields.length) return e.fields;
      setProblem(sendProblem(e));
      return "failed";
    } finally {
      setBusy(false);
    }
  }
  return { busy, go, note: problem ? <p role="alert" className="text-sm text-danger" data-testid="business-failed">{t(problem)}</p> : null };
}

/** What the sarraf writes on its own page, so that nobody can name somebody else's. */
function Mark({ mark }: { mark: string }) {
  const t = useTranslations("business");
  const [copied, setCopied] = useState(false);
  const line = `Dovizir: ${mark}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(line);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard refused: one tap on the line selects it */
    }
  }
  return (
    <div className="flex flex-col gap-sm rounded-md border border-border p-md">
      <h3 className="text-sm font-semibold text-foreground">{t("markTitle")}</h3>
      <p className={hintCls}>{t("markBody")}</p>
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <bdi dir="ltr" className="select-all break-all font-mono text-sm text-foreground" data-testid="business-mark">{line}</bdi>
        <button type="button" className={btn2Cls} onClick={copy} data-testid="business-copy">{copied ? t("copied") : t("copy")}</button>
      </div>
    </div>
  );
}

function BusinessForm({ r, send, onSent, onCancel }: { r: BusinessDetailsReply; send: Send; onSent: () => void; onCancel?: () => void }) {
  const t = useTranslations("business");
  const locale = useLocale();
  const form = useRef<HTMLFormElement>(null);
  const [typed, setTyped] = useState(() => typedFrom(r.details, locale));
  const [bad, setBad] = useState<BusinessProblem[]>([]);
  const [refusals, setRefusals] = useState(0);
  const { busy, go, note } = useSend(send);
  const example: Partial<Record<BusinessField, string>> = { website: ltr("example.com"), telegram: ltr("@name"), instagram: ltr("@name") };

  // To the first wrong field after a refusal, and not while it is being corrected.
  useEffect(() => {
    if (refusals) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refusals]);
  const refuse = (fields: BusinessProblem[]) => {
    setBad(fields);
    setRefusals((n) => n + 1);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const read = readBusiness(typed, locale);
    if (read.bad.length) return refuse(read.bad);
    const answer = await go(read.details);
    if (answer === "sent") onSent();
    else if (answer !== "failed") refuse(answer);
  }

  const field = (k: BusinessField, props: InputHTMLAttributes<HTMLInputElement> & { hint?: string }) => {
    const { hint, ...rest } = props;
    const wrong = bad.includes(k);
    const say = wrong ? t(`bad.${k}`, { example: example[k] ?? "" }) : hint;
    const shared = {
      className: inputCls,
      value: typed[k],
      "data-testid": `business-${k}`,
      // "page": none of the three is given; the first of them takes the focus.
      "aria-invalid": wrong || (k === "website" && bad.includes("page")) || undefined,
      "aria-describedby": say ? `business-${k}-note` : undefined,
    };
    const change = (v: string) => {
      setTyped((was) => ({ ...was, [k]: v }));
      setBad((was) => was.filter((b) => b !== k && !(b === "page" && PAGES.includes(k))));
    };
    return (
      <div className="flex flex-col gap-xs">
        <Field label={t(k)}>
          {k === "address" ? (
            <textarea {...shared} dir="auto" rows={2} maxLength={rest.maxLength} autoComplete="street-address" onChange={(e) => change(e.target.value)} />
          ) : (
            <input {...shared} {...rest} onChange={(e) => change(e.target.value)} />
          )}
        </Field>
        {say ? <p id={`business-${k}-note`} className={wrong ? "text-xs text-danger" : hintCls}>{say}</p> : null}
      </div>
    );
  };
  const latin = { dir: "ltr", autoCapitalize: "none", autoCorrect: "off", spellCheck: false, maxLength: BUSINESS_MAX.website } as const;

  return (
    <form ref={form} noValidate onSubmit={submit} className="flex flex-col gap-lg" data-testid="business-form">
      {field("name", { dir: "auto", autoComplete: "organization", maxLength: BUSINESS_MAX.name })}
      {field("address", { maxLength: BUSINESS_MAX.address, hint: t("addressHint") })}
      {field("phone", { dir: "ltr", type: "tel", inputMode: "tel", autoComplete: "tel", placeholder: "+98…", maxLength: 40, hint: t("phoneHint") })}
      {field("since", { dir: "ltr", inputMode: "numeric", autoComplete: "off", maxLength: 4, hint: t("sinceHint", { year: yearFor(2015, locale) }) })}
      <fieldset className="flex flex-col gap-md">
        <legend className="text-sm font-semibold text-foreground">{t("pages")}</legend>
        <p className={bad.includes("page") ? "text-xs text-danger" : hintCls}>{t(bad.includes("page") ? "bad.page" : "pagesHint")}</p>
        {field("website", { ...latin, type: "url", inputMode: "url", autoComplete: "url", placeholder: "https://…" })}
        {field("telegram", { ...latin, autoComplete: "off" })}
        {field("instagram", { ...latin, autoComplete: "off" })}
      </fieldset>
      <Mark mark={r.mark} />
      {r.approvedAt && r.details ? <p className={hintCls}>{t("editApproved")}</p> : null}
      <div className="flex flex-wrap gap-sm">
        <button type="submit" className={btnCls} disabled={busy} data-testid="business-send">
          {busy ? t("sending") : r.details ? t("sendAgain") : t("send")}
        </button>
        {onCancel ? <button type="button" className={btn2Cls} disabled={busy} onClick={onCancel}>{t("cancel")}</button> : null}
      </div>
      {note}
    </form>
  );
}

function DeleteDetails({ r, send }: { r: BusinessDetailsReply; send: Send }) {
  const t = useTranslations("business");
  const [asking, setAsking] = useState(false);
  const { busy, go, note } = useSend(send);
  if (!asking)
    return <button type="button" className={dangerCls} onClick={() => setAsking(true)} data-testid="business-delete">{t("delete")}</button>;
  return (
    <div className="flex w-full flex-col gap-sm rounded-md bg-danger/10 p-md" role="group" aria-label={t("delete")}>
      <p className="text-sm text-foreground">{t("deleteAsk")}</p>
      <p className="text-sm text-foreground">{t(r.approvedAt ? "deleteApproved" : "deleteUnapproved")}</p>
      <div className="flex flex-wrap gap-sm">
        <button type="button" className={dangerCls} disabled={busy} onClick={() => void go(null)} data-testid="business-delete-yes">{busy ? "…" : t("deleteYes")}</button>
        <button type="button" className={btn2Cls} disabled={busy} onClick={() => setAsking(false)}>{t("deleteNo")}</button>
      </div>
      {note}
    </div>
  );
}

/** What was sent, as it was read. */
function Given({ details }: { details: BusinessDetails }) {
  const t = useTranslations("business");
  const locale = useLocale();
  const shown = typedFrom(details, locale);
  return (
    <dl className="flex flex-col gap-sm" data-testid="business-given">
      {BUSINESS_FIELDS.filter((k) => shown[k]).map((k) => (
        <div key={k}>
          <dt className={hintCls}>{t(k)}</dt>
          <dd className="break-words text-sm text-foreground"><bdi dir={k === "name" || k === "address" ? "auto" : "ltr"}>{k === "telegram" || k === "instagram" ? `@${shown[k]}` : shown[k]}</bdi></dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The sarraf's own details for the check that certification needs: why we ask,
 * who reads them, the line that proves whose page it is, and where the check
 * stands. Reading them takes the desk's read session, so nothing is asked of
 * the phone before a tap.
 */
function DetailsCard() {
  const t = useTranslations("business");
  const date = useFeeDate();
  const { reply: r, open, send } = useBusinessDetails();
  const top = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState<"no" | "yes" | "failed">("no");
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (window.location.hash === "#business") top.current?.scrollIntoView({ block: "start" });
  }, []);

  const state = r?.state;
  const sent = state === "waiting" || state === "checking";
  const form = !!r && (editing || r.state === "change" || (r.state === "none" && !r.details));

  return (
    <div id="business" ref={top} data-testid="business-card" data-state={state}>
      <Card
        title={t("title")}
        hint={t("why")}
        help={state ? <span className={`shrink-0 whitespace-nowrap rounded-pill px-md py-xs text-xs font-semibold ${CHIP[state]}`} data-testid="business-state">{t(`state.${state}`)}</span> : undefined}
      >
        <div className="flex flex-col gap-lg">
          <p className="text-sm text-foreground">{t("who")}</p>
          {!r ? (
            <div className="flex flex-col items-start gap-sm">
              <button
                type="button"
                className={btnCls}
                disabled={opening === "yes"}
                data-testid="business-open"
                onClick={() => {
                  setOpening("yes");
                  open().then(() => setOpening("no"), () => setOpening("failed"));
                }}
              >
                {opening === "yes" ? "…" : t("open")}
              </button>
              {opening === "failed" ? <p role="alert" className="text-sm text-danger">{t("openFailed")}</p> : null}
            </div>
          ) : (
            <>
              <div role="status" className="empty:hidden" data-testid="business-standing">
                {sent ? (
                  <Msg>{t(state === "waiting" ? "sentWaiting" : r.approvedAt ? "sentAgain" : "sent", { date: date(r.changedAt!) })}</Msg>
                ) : r.state === "approved" ? (
                  <Msg tone="success">{t("approvedOn", { date: date(r.approvedAt!) })}</Msg>
                ) : r.state === "change" ? (
                  <div className="rounded-md bg-warning/20 p-md text-sm text-foreground">
                    <p>{t(r.request ? "changeAsk" : "changeNoReason")}</p>
                    {r.request ? <p dir="auto" className="mt-sm break-words font-medium" data-testid="business-request">{r.request}</p> : null}
                  </div>
                ) : r.approvedAt ? (
                  <Msg>{t("deletedApproved")}</Msg>
                ) : null}
              </div>
              {form ? (
                <BusinessForm
                  key={r.version}
                  r={r}
                  send={send}
                  onSent={() => {
                    setEditing(false);
                    top.current?.scrollIntoView({ block: "start" });
                  }}
                  onCancel={editing && r.state !== "change" && r.state !== "none" ? () => setEditing(false) : undefined}
                />
              ) : r.details ? (
                <>
                  {sent ? <Mark mark={r.mark} /> : null}
                  <Given details={r.details} />
                </>
              ) : (
                <p className="text-sm text-muted">{t("noDetails")}</p>
              )}
              {!form || r.details ? (
                <div className="flex flex-wrap gap-sm">
                  {!form ? <button type="button" className={btn2Cls} onClick={() => setEditing(true)} data-testid="business-edit">{t(r.details ? "edit" : "add")}</button> : null}
                  {r.details ? <DeleteDetails key={r.version} r={r} send={send} /> : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

export function BusinessDetailsCard() {
  const { address } = useAccount();
  return address ? <DetailsCard key={address} /> : null;
}
