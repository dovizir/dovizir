"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePublicClient } from "wagmi";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { formatIou } from "@dovizir/sdk";
import { RecipientBlockedNote } from "@/components/recovery/holding-note";
import { V1cScanner } from "@/components/v1c-scanner";
import { CheckCode } from "@/components/check-code";
import { QrCode } from "@/components/notes/qr-code";
import { courierPayCode } from "@/lib/courier/pay-code";
import {
  OfflineAllowanceCard,
  OnlineBadge,
  PromiseBanner,
  RefusalCard,
  StatusPill,
  UnsettledNotes,
  useFormatDate,
} from "@/components/v11-courier";
import { noteKey, noteToText, parseNoteInput, type CourierNote } from "@/lib/courier/codec";
import { confirmPayerKeyOnline, verifyNote, type Verification } from "@/lib/courier/verify";
import { listInbox, putInbox, type InboxItem } from "@/lib/courier/store";
import {
  useCourierConfig,
  useCourierSettlement,
  useCourierStore,
  useMe,
  useNowS,
  usePayeeProfile,
  verifyContext,
} from "@/lib/courier/hooks";
import { allowanceOf, checkNoteLimits, isUnsettled, loadPayeeProfile, type Refusal } from "@/lib/courier/limits";

/**
 * Payee: scan / open a note, see it verified ON THIS PHONE (no network), keep
 * it in IndexedDB, and let the settlement loop relay it once online. Also the
 * landing for shared links: /courier/n#<note>.
 */
export default function CourierReceivePage() {
  const t = useTranslations("v11courier");
  const tc = useTranslations("v1c");
  const cfg = useCourierConfig();
  const me = useMe();
  const { online, settleNow } = useCourierSettlement();
  const { inbox } = useCourierStore();
  const client = usePublicClient();
  const [scanning, setScanning] = useState(false);
  const [paste, setPaste] = useState("");
  const [note, setNote] = useState<CourierNote | null>(null);
  const [check, setCheck] = useState<Verification | null>(null);
  const [bad, setBad] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const profile = usePayeeProfile(me);
  const nowS = useNowS();
  // Accepting is check-then-save: serialize it, so two notes opened at once
  // cannot both fit under a limit only one of them fits under.
  const accepting = useRef<Promise<unknown>>(Promise.resolve());

  const open = useCallback(
    async (text: string) => {
      setScanning(false);
      setBad(false);
      setRefusal(null);
      try {
        const n = parseNoteInput(text);
        let v = await verifyNote(n, verifyContext(cfg));
        // Online: ask the payer's account whether the key is a CURRENT owner.
        // Upgrades keyOnly, and catches a creation key the payer has removed.
        if (v.signature === "valid" && n.sig.kind === "passkey" && online && client) {
          const owner = await confirmPayerKeyOnline(client, n);
          if (owner === true && v.binding === "keyOnly") v = { ...v, binding: "online", payer: "proven" };
          if (owner === false) v = { ...v, binding: "notOwner", payer: "unproven", ok: false };
        }
        setNote(n);
        setCheck(v);
        // Keep only verified notes that pay THIS phone's account: those are
        // the ones it can (and will) settle with sponsored gas.
        if (v.ok && me && n.auth.to.toLowerCase() === me.toLowerCase()) {
          const key = noteKey(n);
          const accept = accepting.current.then(async () => {
            // Offline exposure limits (limits.ts), against the inbox as it is
            // NOW. A note already kept was accepted earlier: never re-judged.
            const held = await listInbox();
            if (held.some((i) => i.key === key)) return true;
            const c = checkNoteLimits({
              note: { key, ...n.auth },
              payerProven: v.payer === "proven",
              profile: loadPayeeProfile(me),
              inbox: held,
              account: me,
              online,
              nowS: Date.now() / 1000,
            });
            if (!c.ok) {
              setRefusal(c.refusal);
              return false;
            }
            const item: InboxItem = {
            key: noteKey(n),
            note: noteToText(n),
            from: n.auth.from,
            to: n.auth.to,
            amount: n.auth.amount.toString(),
            validBefore: Number(n.auth.validBefore),
            status: "pending",
              payerProven: v.payer === "proven",
              receivedAt: Date.now(),
              updatedAt: Date.now(),
            };
            await putInbox(item);
            return true;
          });
          accepting.current = accept.catch(() => {});
          if (await accept) settleNow();
        }
      } catch {
        setNote(null);
        setCheck(null);
        setRefusal(null);
        setBad(true);
      }
    },
    [cfg, me, settleNow, online, client],
  );

  // Shared link landing: the note rides in the fragment (never sent to a server).
  // Read once, then drop it from the address bar and history (synced history,
  // a later share of "this page"); `open` re-runs with it when the account loads.
  const [landing] = useState(() => (typeof window === "undefined" ? "" : window.location.hash));
  useEffect(() => {
    if (landing.length > 1 && window.location.hash) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, [landing]);
  useEffect(() => {
    if (landing.length > 1) open(landing);
  }, [open, landing]);

  const stored = note ? inbox.find((i) => i.key === noteKey(note)) : undefined;
  const forMe = !!note && !!me && note.auth.to.toLowerCase() === me.toLowerCase();
  const allowance = useMemo(() => allowanceOf({ profile, inbox, account: me, nowS }), [profile, inbox, me, nowS]);
  const unsettled = useMemo(
    () => inbox.filter((i) => !!me && i.to.toLowerCase() === me.toLowerCase() && isUnsettled(i, nowS)),
    [inbox, me, nowS],
  );

  return (
    <div className="flex flex-col gap-xl">
      <div className="flex items-center justify-between gap-md">
        <h1 className="text-xl font-medium text-foreground">{t("receiveTitle")}</h1>
        <OnlineBadge online={online} />
      </div>
      <PromiseBanner />

      {me && !note && (
        <section data-testid="courier-pay-code" className="flex flex-col items-center gap-md rounded-lg bg-surface p-xl text-center shadow-card">
          <p className="text-sm text-muted">{t("myCodeHint")}</p>
          <QrCode value={courierPayCode(me)} size={208} />
          <p className="text-sm text-foreground">
            <span className="block text-xs text-muted">{tc("yourCheckCode")}</span>
            <CheckCode address={me} testid="my-check-code" />
          </p>
        </section>
      )}

      {note && check ? (
        <NoteCard
          note={note}
          check={check}
          forMe={forMe}
          stored={stored}
          refusal={stored ? null : refusal}
          online={online}
          onSettle={() => settleNow(stored?.key)}
        />
      ) : null}
      {me && <OfflineAllowanceCard allowance={allowance} profile={profile} />}
      {bad && <p className="rounded-md bg-danger/10 p-lg text-sm text-danger">{t("badNote")}</p>}

      <section className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card">
        {scanning ? (
          <V1cScanner onResult={open} onClose={() => setScanning(false)} />
        ) : (
          <button
            type="button"
            data-testid="courier-scan"
            onClick={() => setScanning(true)}
            className="rounded-pill bg-primary py-md text-sm font-bold text-primary-foreground"
          >
            {t("scanNote")}
          </button>
        )}
        <label htmlFor="courier-paste" className="text-sm font-medium text-muted">
          {t("pasteLabel")}
        </label>
        <div className="flex gap-sm">
          <input
            id="courier-paste"
            dir="ltr"
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            placeholder="https://…/courier/n#…"
            className="min-w-0 flex-1 rounded-md border border-border bg-surface-alt px-lg py-md text-sm text-foreground outline-none placeholder:text-muted focus:border-focus"
          />
          <button
            type="button"
            onClick={() => open(paste)}
            disabled={!paste.trim()}
            className="rounded-pill border border-primary px-lg text-sm font-medium text-primary disabled:opacity-50"
          >
            {t("open")}
          </button>
        </div>
      </section>
      {me && <UnsettledNotes items={unsettled} nowS={nowS} />}
      <Link href="/courier" className="text-center text-sm text-primary">
        {t("inboxTitle")}
      </Link>
    </div>
  );
}

function Row({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="flex items-start justify-between gap-md py-sm" data-testid={testId}>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="text-end text-sm font-medium text-foreground">{children}</dd>
    </div>
  );
}

function NoteCard({
  note,
  check,
  forMe,
  stored,
  refusal,
  online,
  onSettle,
}: {
  note: CourierNote;
  check: Verification;
  forMe: boolean;
  stored?: InboxItem;
  refusal: Refusal | null;
  online: boolean;
  onSettle: () => void;
}) {
  const t = useTranslations("v11courier");
  const tv = useTranslations("v1h");
  const fmt = useFormatDate();
  const sigOk = check.signature === "valid";
  const unproven = sigOk && check.payer === "unproven" && stored?.status !== "settled";
  return (
    <section data-testid="courier-note" className="flex flex-col gap-md rounded-lg bg-surface p-xl shadow-card">
      <p className="text-center text-3xl font-extrabold text-foreground" dir="ltr">
        {formatIou(note.auth.amount)}
      </p>
      <p className="text-center text-xs font-medium text-muted">{t("checksTitle")}</p>
      {unproven && (
        <div data-testid="courier-unverified-payer" className="rounded-md border border-warning bg-warning/10 p-md text-sm text-foreground">
          <p className="font-bold">⚠ {t(check.binding === "notOwner" ? "payerNotOwner" : "payerUnverified")}</p>
          <p className="mt-xs">{t(check.binding === "notOwner" ? "payerNotOwnerHint" : "payerUnverifiedHint")}</p>
        </div>
      )}
      {refusal && <RefusalCard refusal={refusal} />}
      {forMe && (refusal?.reason === "words" || stored?.status === "words") && <RecipientBlockedNote self />}
      <dl className="divide-y divide-border">
        {/* People, not addresses: the number each one's own phone shows. */}
        <Row label={t("from")}>
          {tv("checkCode")} <CheckCode address={note.auth.from} testid="courier-from-code" className="text-base" />
        </Row>
        <Row label={t("to")}>
          {tv("checkCode")} <CheckCode address={note.auth.to} testid="courier-to-code" className="text-base" />
        </Row>
        <Row label={t("checkSignature")} testId="courier-check-sig">
          {/* A keyOnly signature is valid for SOME key, which proves nothing
              about the payer: never a green tick. */}
          <span className={!sigOk ? "text-danger" : check.payer === "proven" ? "text-success" : "text-foreground"}>
            {!sigOk ? `✗ ${t("sigInvalid")}` : check.payer === "proven" ? `✓ ${t("sigValid")}` : `⚠ ${t("payerUnverified")}`}
          </span>
        </Row>
        {sigOk && (
          <Row label={t("checkSigner")}>
            <span className={check.payer === "proven" ? "text-success" : check.binding === "notOwner" ? "text-danger" : "text-foreground"}>
              {check.binding === "account"
                ? t("bindingAccount")
                : check.binding === "online"
                  ? t("bindingOnline")
                  : check.binding === "eoa"
                    ? t("bindingEoa")
                    : check.binding === "notOwner"
                      ? t("payerNotOwner")
                      : t("bindingKeyOnly")}
            </span>
          </Row>
        )}
        <Row label={t("checkNetwork")}>
          <span className={check.domain === "ok" ? "text-success" : "text-danger"}>
            {check.domain === "ok" ? `✓ ${t("networkOk")}` : `✗ ${t("networkWrong")}`}
          </span>
        </Row>
        <Row label={t("checkExpiry")}>
          <span className={check.time === "expired" || check.time === "badWindow" ? "text-danger" : ""}>
            {check.time === "expired" ? t("expired") : fmt(Number(note.auth.validBefore))}
          </span>
        </Row>
        {!refusal && (
          <Row label={t("statusLabel")} testId="courier-check-status">
            <StatusPill status={stored?.status ?? (check.ok ? "pending" : check.time === "expired" ? "expired" : "invalid")} />
          </Row>
        )}
      </dl>
      {!forMe && <p className="rounded-md bg-danger/10 p-md text-sm text-danger">{t("notForYou")}</p>}
      {stored && <p className="text-xs text-muted">{t("saved")}</p>}
      {stored && online && stored.status !== "settled" && stored.status !== "relaying" && (
        <button type="button" onClick={onSettle} className="rounded-pill border border-primary py-sm text-sm font-medium text-primary">
          {t("settleNow")}
        </button>
      )}
    </section>
  );
}
