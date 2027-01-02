/**
 * Silence is receipt: three days after a part was marked sent with a receipt
 * and its tracking code, the escrow releases the hawala if the receiver said
 * nothing. So it is said before hawala goes into the escrow (BeforeFunding)
 * and before somebody marks a payment (BeforeMark), and while an answer is
 * open every screen of a deal says the exact time and what happens then
 * (SilenceNote). "Not received" is one tap (NotReceived) until the hawala has
 * left escrow; once the time has passed the payer can carry the release out
 * (ReleaseNow). The first screen repeats what waits for an answer
 * (AwaitingAnswers), also before any sign-in.
 */
"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { SILENCE_WINDOW_S, tomanEscrowAbi } from "@dovizir/sdk";
import { Card, Msg, TxStatus, btn2Cls, btnCls } from "@/components/v1d-ui";
import { Toman, Usdt, useNow, useTomanErrorText } from "@/components/toman/ui";
import { useRampSession } from "@/lib/ramp-auth";
import { AnswerCancelled, dealLink, disputeLink, useAnswers, useNotReceived, type AnswerSpeed, type MyAnswers, type Silence, type WaitingAnswer } from "@/lib/toman/api";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";
import { useTx } from "@/lib/v1d/use-v1d";

/** A release time in full: the day, the date, the hour and the minute (this phone's time zone). */
export function useExactTime() {
  const locale = useLocale();
  return (at: number) => new Date(at * 1000).toLocaleString(locale, { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
}

/** The time has passed without an answer, the hawala may leave escrow, and nothing carried that out yet. */
const overdue = (s: Silence, now: number) => s.onSilence === "release" && !s.paused && !s.counted && now >= s.releaseAt;

/**
 * What happens if the receiver stays silent, and exactly when; once the time
 * has passed, what still can be done. `mine`: I am the receiver. `owner`: I am
 * the sarraf, a customer buys my hawala and my representative is the receiver.
 */
export function SilenceNote({ silence, mine, owner = false }: { silence: Silence | null | undefined; mine: boolean; owner?: boolean }) {
  const t = useTranslations("toman.answer");
  const exact = useExactTime();
  const now = useNow(30_000);
  if (!silence) return null;
  const stops = mine || owner; // whose "Not received" still counts
  const release = silence.onSilence === "release";
  const key = silence.counted
    ? stops ? "counted" : "otherCounted"
    : overdue(silence, now)
      ? stops ? "passed" : "otherPassed"
      : mine
        ? release ? "meRelease" : "meDispute"
        : owner
          ? release ? "ownerRelease" : "ownerDispute"
          : release ? "otherRelease" : "otherDispute";
  const text = (
    <span
      data-testid="silence-note"
      data-says={key}
      data-on-silence={silence.onSilence}
      data-release-at={silence.releaseAt}
      data-paused={silence.paused ? "1" : "0"}
      data-counted={silence.counted ? "1" : "0"}
    >
      {t(key, { time: exact(silence.releaseAt) })}
      {silence.paused ? ` ${t("paused")}` : ""}
    </span>
  );
  return stops ? <Msg tone="danger">{text}</Msg> : <p className="text-sm text-foreground">{text}</p>;
}

/** Said before hawala goes into the escrow. `owner`: a sarraf's, whose representative will have to answer. */
export function BeforeFunding({ owner = false }: { owner?: boolean }) {
  const t = useTranslations("toman.answer");
  return (
    <p className="text-sm text-foreground" data-testid="before-funding">
      {owner ? t("ownerBefore") : t("sellerBefore")}
    </p>
  );
}

/** Said before a payer marks a payment as sent. `releases`: a receipt and its number together; cash never releases. */
export function BeforeMark({ releases, cash = false }: { releases: boolean; cash?: boolean }) {
  const t = useTranslations("toman.answer");
  const exact = useExactTime();
  const time = exact(useNow(30_000) + SILENCE_WINDOW_S);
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
 * for, the receiver's same answer is signed and our server sends it (`owner`:
 * the sarraf whose hawala it is pays its own step).
 */
export function NotReceived({
  parts,
  reason = 1,
  owner = false,
  onDone,
}: {
  parts: { dealId: string; partId: number }[];
  reason?: 1 | 2 | 3 | 4;
  owner?: boolean;
  onDone?: () => Promise<unknown>;
}) {
  const t = useTranslations("toman.answer");
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const answer = useNotReceived(!owner);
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

/**
 * For the payer, once the time has passed without an answer: anyone may have
 * the escrow count the toman as received, so nobody has to wait for our server.
 */
export function ReleaseNow({ silence, parts, onDone }: { silence: Silence | null | undefined; parts: { dealId: string; partId: number }[]; onDone?: () => Promise<unknown> }) {
  const t = useTranslations("toman.answer");
  const now = useNow(5_000);
  const qc = useQueryClient();
  const tx = useTx();
  const [busy, setBusy] = useState(false);
  if (!silence || !parts.length || !overdue(silence, now)) return null;
  async function go() {
    setBusy(true);
    try {
      for (const p of parts) if (!(await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "settle", args: [BigInt(p.dealId), BigInt(p.partId)] }))) return;
      await onDone?.();
    } finally {
      await qc.invalidateQueries({ queryKey: ["toman"] });
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-xs">
      <button type="button" className={btnCls} data-testid="release-now" disabled={busy} onClick={() => void go().catch(() => undefined)}>
        {t("releaseNow")}
      </button>
      <p className="text-xs text-muted">{t("releaseNowHint")}</p>
      {tx.state.status === "error" || tx.state.status === "pending" ? <TxStatus state={tx.state} /> : null}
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

/** A sarraf's own hawala, sold by its representative, which has not answered: the release comes near, or the time has passed. */
function Owned({ w }: { w: MyAnswers["owned"][number] }) {
  const t = useTranslations("toman.answer");
  return (
    <li className="flex flex-col gap-sm py-md" data-testid="owned-answer" data-deal={w.dealId} data-part={w.partId}>
      <p className="flex flex-wrap justify-between gap-sm text-sm">
        <span className="font-bold text-foreground">{w.toman ? <Toman value={w.toman} /> : t("noRecord")}</span>
        <span>
          <Usdt value={w.usdt} />
          {w.representative ? (
            <>
              {" · "}
              <bdi dir="ltr">@{w.representative}</bdi>
            </>
          ) : null}
        </span>
      </p>
      <SilenceNote silence={w} mine={false} owner />
      <Link to={disputeLink(w.dealId, w.partId, true)} className={`${btn2Cls} text-center`} data-testid="owned-open">
        {t("open")}
      </Link>
      <NotReceived parts={[w]} owner />
    </li>
  );
}

/** Nobody is signed in yet (every fresh start): how many payments wait for this account, and one tap to see them. */
function SignInToAnswer({ count, releaseAt, busy, onOpen }: { count: number; releaseAt: number | null; busy: boolean; onOpen: () => void }) {
  const t = useTranslations("toman.answer");
  const exact = useExactTime();
  const now = useNow(30_000);
  return (
    <Card title={t("title")}>
      <div className="flex flex-col gap-sm" data-testid="answers-waiting" data-count={count} data-release-at={releaseAt ?? ""}>
        <p className="text-sm text-foreground">{t("waitingN", { n: count })}</p>
        {releaseAt !== null ? <Msg tone="danger">{now >= releaseAt ? t("passed") : t(count === 1 ? "meRelease" : "waitingFirst", { time: exact(releaseAt) })}</Msg> : null}
        <button type="button" className={btnCls} data-testid="answers-sign-in" disabled={busy} onClick={onOpen}>
          {t("signIn")}
        </button>
        <p className="text-xs text-muted">{t("signInHint")}</p>
      </div>
    </Card>
  );
}

/**
 * What waits for my answer, and how fast I usually answer; for a sarraf also
 * what its representatives leave open. Before any sign-in only how many, and
 * the first time. Nothing when nothing waits.
 */
export function AwaitingAnswers({ showMine = false }: { showMine?: boolean }) {
  const t = useTranslations("toman.answer");
  const qc = useQueryClient();
  const session = useRampSession();
  const { signedIn, list, count } = useAnswers();
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState(false);
  async function open() {
    setBusy(true);
    try {
      await session.ensure(true);
      setAsked(true);
    } catch {
      /* the prompt was closed, or there is no connection: the card stays */
    } finally {
      setBusy(false);
      await qc.invalidateQueries({ queryKey: ["toman"] });
    }
  }
  if (!signedIn) return count && count.count > 0 ? <SignInToAnswer count={count.count} releaseAt={count.releaseAt} busy={busy} onOpen={() => void open()} /> : null;
  const waiting = list?.waiting ?? [];
  const owned = list?.owned ?? [];
  const mine = list?.mine;
  const own = showMine && mine && (mine.usually || mine.streak > 1);
  return (
    <>
      {waiting.length || own ? (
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
      ) : null}
      {/* Signed in for this, and it was answered or released in the meantime. */}
      {asked && list && !waiting.length ? <Msg>{t("nothingWaits")}</Msg> : null}
      {owned.length ? (
        <Card title={t("ownedTitle")} hint={t("ownedHint")}>
          <ul className="divide-y divide-border">
            {owned.map((w) => (
              <Owned key={`${w.dealId}-${w.partId}`} w={w} />
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}
