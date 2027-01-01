/**
 * Silence is receipt: three days after a part was marked sent with a receipt
 * and its tracking code, the escrow releases the hawala if the receiver said
 * nothing. So every screen of a deal says the exact time and what happens then
 * (SilenceNote), before somebody marks a payment (BeforeMark) and while the
 * other side has to answer; "Not received" is one tap (NotReceived), and the
 * first screen repeats what waits for an answer (AwaitingAnswers).
 */
"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { TOMAN_CONFIRM_WINDOW_S } from "@dovizir/sdk";
import { Card, Msg, btn2Cls } from "@/components/v1d-ui";
import { Toman, Usdt, useNow, useTomanErrorText } from "@/components/toman/ui";
import { AnswerCancelled, dealLink, useAnswers, useNotReceived, type AnswerSpeed, type Silence, type WaitingAnswer } from "@/lib/toman/api";

/** A release time in full: the day, the date, the hour and the minute (this phone's time zone). */
export function useExactTime() {
  const locale = useLocale();
  return (at: number) => new Date(at * 1000).toLocaleString(locale, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
}

/** What happens if the receiver stays silent, and exactly when. `mine`: I am the receiver. */
export function SilenceNote({ silence, mine }: { silence: Silence | null | undefined; mine: boolean }) {
  const t = useTranslations("toman.answer");
  const exact = useExactTime();
  if (!silence) return null;
  const key = mine ? (silence.onSilence === "release" ? "meRelease" : "meDispute") : silence.onSilence === "release" ? "otherRelease" : "otherDispute";
  const text = (
    <span data-testid="silence-note" data-on-silence={silence.onSilence} data-release-at={silence.releaseAt} data-paused={silence.paused ? "1" : "0"}>
      {t(key, { time: exact(silence.releaseAt) })}
      {silence.paused ? ` ${t("paused")}` : ""}
    </span>
  );
  return mine ? <Msg tone="danger">{text}</Msg> : <p className="text-sm text-foreground">{text}</p>;
}

/** Said before a payer marks a payment as sent. `releases`: a receipt and its number together; cash never releases. */
export function BeforeMark({ releases, cash = false }: { releases: boolean; cash?: boolean }) {
  const t = useTranslations("toman.answer");
  const exact = useExactTime();
  const time = exact(useNow(30_000) + TOMAN_CONFIRM_WINDOW_S);
  return (
    <p className="text-sm text-foreground" data-testid="before-mark" data-releases={releases && !cash ? "1" : "0"}>
      {cash ? t("beforeCash", { time }) : releases ? t("before", { time }) : t("beforeDispute", { time })}
    </p>
  );
}

/** How fast the representative or sarraf this payer waits for usually answers. */
export function UsuallyAnswers({ speed }: { speed: AnswerSpeed | null | undefined }) {
  const t = useTranslations("toman.answer.usually");
  if (!speed) return null;
  return (
    <p className="text-xs text-muted" data-testid="usually-answers" data-speed={speed}>
      {t(`s${speed}`)}
    </p>
  );
}

/**
 * One tap: the toman did not arrive. Opens a dispute on every part given (one
 * payment may cover two), which stops the release. If the step cannot be paid
 * for, the same answer is signed and our server sends it.
 */
export function NotReceived({ parts, reason = 1, onDone }: { parts: { dealId: string; partId: number }[]; reason?: 1 | 2 | 3 | 4; onDone?: () => Promise<unknown> }) {
  const t = useTranslations("toman.answer");
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const answer = useNotReceived();
  const [busy, setBusy] = useState(false);
  const [relayed, setRelayed] = useState(false);
  const [error, setError] = useState("");
  if (!parts.length) return null;
  async function go() {
    setBusy(true);
    setError("");
    try {
      for (const p of parts) if ((await answer(p.dealId, p.partId, reason)) === "relayed") setRelayed(true);
      await onDone?.();
    } catch (e) {
      if (!(e instanceof AnswerCancelled)) setError(errorText(e));
    } finally {
      await qc.invalidateQueries({ queryKey: ["toman"] });
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-xs">
      <button type="button" className={btn2Cls} data-testid="not-received" disabled={busy} onClick={() => void go()}>
        {t("notReceived")}
      </button>
      <p className="text-xs text-muted">{t("notReceivedHint")}</p>
      {relayed ? <Msg>{t("relayed")}</Msg> : null}
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

function Waiting({ w }: { w: WaitingAnswer }) {
  const t = useTranslations("toman.answer");
  return (
    <li className="flex flex-col gap-sm py-md" data-testid="awaiting-answer" data-deal={w.dealId} data-part={w.partId}>
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="font-bold text-foreground">{w.toman ? <Toman value={w.toman} /> : t("noRecord")}</span>
        <Usdt value={w.usdt} />
      </p>
      <SilenceNote silence={w} mine />
      {w.sentBack ? <Msg tone="danger">{t("sentBack")}</Msg> : w.hasReceipt === false && w.onSilence === "release" ? <Msg tone="danger">{t("noReceipt")}</Msg> : null}
      {w.flow && w.ref && !w.sentBack ? (
        <Link to={dealLink(w.flow, w.ref, w.as ?? "customer")} className={`${btn2Cls} text-center`} data-testid="awaiting-open">
          {t("open")}
        </Link>
      ) : null}
      <NotReceived parts={[w]} />
    </li>
  );
}

/** What waits for my answer, and how fast I usually answer. Nothing until a read session exists, or when nothing waits. */
export function AwaitingAnswers({ showMine = false }: { showMine?: boolean }) {
  const t = useTranslations("toman.answer");
  const q = useAnswers();
  const waiting = q.data?.waiting ?? [];
  const mine = q.data?.mine;
  const own = showMine && mine && (mine.usually || mine.streak > 1);
  if (!waiting.length && !own) return null;
  return (
    <Card title={waiting.length ? t("title") : t("mineTitle")} hint={waiting.length ? t("hint") : undefined}>
      {waiting.length ? (
        <ul className="divide-y divide-border">
          {waiting.map((w) => (
            <Waiting key={`${w.dealId}-${w.partId}`} w={w} />
          ))}
        </ul>
      ) : null}
      {own ? (
        <div className="flex flex-col gap-xs text-sm" data-testid="my-answers">
          {mine.usually ? <p className="text-foreground">{t(`mine.s${mine.usually}`)}</p> : null}
          {mine.streak > 1 ? <p className="text-foreground">{t("streak", { n: mine.streak })}</p> : null}
          <p className="text-xs text-muted">{t("same")}</p>
        </div>
      ) : null}
    </Card>
  );
}
