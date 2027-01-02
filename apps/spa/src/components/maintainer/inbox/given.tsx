/** What the sarraf wrote about its business. A stranger's words: plain text, its own direction, never endless. */
import { useState } from "react";
import { Link } from "react-router-dom";
import { useLocale, useTranslations } from "next-intl";
import { BUSINESS_MAX, instagramName, plainLine, telegramName, type BusinessDetails, type BusinessDetailsReply, type BusinessField } from "@dovizir/sdk";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { plainText } from "@/lib/maintainer/decisions";
import { askProblem, type Given } from "@/lib/maintainer/given";
import { BUSINESS_FIELDS, typedFrom } from "@/lib/v1d/business";
import { PageLink } from "./evidence";
import { useWhen } from "./words";

const SHOWN_VERSIONS = 20;

/** Where a page can be opened. A name that is not one makes no link. */
const pageOf = (k: BusinessField, v: string): string | null =>
  k === "website" ? v
  : k === "telegram" && telegramName(v) === v ? `https://t.me/s/${v}`
  : k === "instagram" && instagramName(v) === v ? `https://www.instagram.com/${v}/`
  : null;

function Fields({ details, now }: { details: BusinessDetails; now?: BusinessDetails | null }) {
  const t = useTranslations("business");
  const tg = useTranslations("maintainer.given");
  const shown = typedFrom(details, useLocale());
  return (
    <dl className="flex flex-col gap-sm">
      {BUSINESS_FIELDS.filter((k) => shown[k]).map((k) => {
        const page = pageOf(k, shown[k]);
        return (
          <div key={k} data-testid={`given-${k}`}>
            <dt className="text-xs text-muted">
              {t(k)}
              {now && now[k] !== details[k] ? <span className="font-semibold text-foreground"> · {tg("differs")}</span> : null}
            </dt>
            <dd className="break-words text-sm text-foreground">
              {page ? <PageLink url={page} /> : <bdi dir={k === "name" || k === "address" ? "auto" : "ltr"}>{plainText(shown[k], BUSINESS_MAX.address)}</bdi>}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** The details as they stand now, and what this check was about if that is something else. */
export function GivenView({ r, about, late = false, next }: { r: BusinessDetailsReply; about: number | null; late?: boolean; next?: string }) {
  const t = useTranslations("maintainer.given");
  const when = useWhen();
  const date = r.changedAt === null ? "" : when(r.changedAt);
  const changed = about !== null && r.version !== about;
  const earlier = (r.history ?? []).filter((h) => h.version !== r.version).reverse();
  return (
    <div className="flex flex-col gap-md">
      {late || changed ? (
        <div role="alert" className="flex flex-col gap-sm rounded-md bg-danger/10 p-md text-sm text-danger" data-testid="given-changed">
          <p>{t(late ? "late" : r.details ? "changed" : "removed", { date })}</p>
          {next ? <Link to={next} className="tap-link font-semibold underline">{t("toNew")}</Link> : <p>{t("newSoon")}</p>}
        </div>
      ) : null}
      {r.details ? (
        <>
          <p className="text-xs text-muted">{t("sentOn", { date })}</p>
          <Fields details={r.details} />
          <div>
            <p className="text-xs text-muted">{t("line")}</p>
            <bdi dir="ltr" className="break-all font-mono text-sm text-foreground">Dovizir: {plainText(r.mark, 60)}</bdi>
          </div>
        </>
      ) : changed ? null : (
        <p className="text-sm text-foreground">{r.version ? t("deleted", { date }) : t("none")}</p>
      )}
      {r.request ? (
        <div className="rounded-md bg-warning/20 p-md text-sm text-foreground" data-testid="given-request">
          <p>{t("asked")}</p>
          <p dir="auto" className="mt-xs break-words font-medium">{plainText(r.request, BUSINESS_MAX.request)}</p>
        </div>
      ) : null}
      {earlier.length ? (
        <div className="flex flex-col gap-xs border-t border-border pt-md" data-testid="given-earlier">
          <p className="text-sm font-semibold text-foreground">{t("earlier", { n: String(earlier.length) })}</p>
          {earlier.slice(0, SHOWN_VERSIONS).map((h) => (
            <details key={h.version}>
              <summary className="flex min-h-[44px] cursor-pointer items-center text-sm font-medium text-primary">{t(h.deleted ? "deletedOn" : "versionOn", { date: when(h.at) })}</summary>
              {h.details ? <Fields details={h.details} now={r.details} /> : <p className="text-sm text-muted">{t("wiped")}</p>}
            </details>
          ))}
          {earlier.length > SHOWN_VERSIONS ? <p className="text-xs text-muted">{t("onlyLast", { n: String(SHOWN_VERSIONS) })}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

export function GivenCard({ given, late, next }: { given: Given; late: boolean; next?: string }) {
  const t = useTranslations("maintainer.given");
  return (
    <Card title={t("title")} hint={t("hint")}>
      <div data-testid="maintainer-given">
        {given.unread ? <Msg tone="danger">{t("unread")}</Msg> : null}
        {given.reply ? <GivenView r={given.reply} about={given.about} late={late} next={next} /> : given.unread ? null : <p className="text-sm text-muted">…</p>}
      </div>
    </Card>
  );
}

/** Tells the sarraf what has to change before its business can be approved. Signed, not sent to the chain. */
export function AskForChange({ given, online, onAsked }: { given: Given; online: boolean; onAsked: () => void }) {
  const t = useTranslations("maintainer.given");
  const tf = useTranslations("business.sendFailed");
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | ReturnType<typeof askProblem>>("idle");
  if (state === "done") return <div data-testid="given-ask-done"><Msg tone="success">{t("askDone")}</Msg></div>;
  if (!given.reply?.details || given.changed) return state === "changed" ? <Msg tone="danger">{t("askChanged")}</Msg> : null;
  if (!open)
    return <button type="button" data-testid="given-ask" className={`${btn2Cls} min-h-[48px] w-full`} disabled={!online} onClick={() => setOpen(true)}>{t("ask")}</button>;
  const words = plainLine(text);
  return (
    <form
      className="flex flex-col gap-md rounded-md border border-border p-md"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!words || state === "busy") return;
        setState("busy");
        try {
          await given.ask(words);
          setState("done");
          onAsked();
        } catch (x) {
          const why = askProblem(x);
          setState(why);
          if (why === "changed") void given.readVersion().catch(() => {});
        }
      }}
    >
      <Field label={t("askLabel")}>
        <textarea dir="auto" rows={3} maxLength={BUSINESS_MAX.request} className={inputCls} data-testid="given-ask-text" value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <p className="text-xs text-muted">{t("askHint")}</p>
      {state === "clock" || state === "other" ? <p role="alert" className="text-sm text-danger">{state === "clock" ? tf("clock") : t("askFailed")}</p> : null}
      <div className="flex flex-wrap gap-sm">
        <button type="submit" data-testid="given-ask-send" className={`${btnCls} min-h-[48px]`} disabled={!words || state === "busy" || !online}>{t("askSend")}</button>
        <button type="button" className={`${btn2Cls} min-h-[48px]`} disabled={state === "busy"} onClick={() => setOpen(false)}>{t("askCancel")}</button>
      </div>
    </form>
  );
}
