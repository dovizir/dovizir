/**
 * A problem with a toman deal (stage 5), one part at a time, for every side:
 *   the two sides   the reason and evidence, the judges (refuse one), giving
 *                   way, the split both sign, and the evidence file;
 *   the judge       (a sarraf's desk) the evidence and the decision with its
 *                   written reason, in its turn.
 * The escrow decides every step; its deadlines run on its own clock
 * (`chainNow`), shown here as local time. Members never see an address:
 * a judge's is drawn only by `judgeAddress`, which the desk page alone passes.
 */
"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { decodeFunctionData, zeroHash, type Hex } from "viem";
import { toPayeeFor, tomanEscrowAbi } from "@dovizir/sdk";
import { Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { ReceiptImage, Toman, Usdt, useTomanErrorText } from "@/components/toman/ui";
import { Until } from "@/components/toman/order-part";
import { NotReceived, ReleaseNow, SilenceNote, UsuallyAnswers } from "@/components/toman/answer";
import { parseTomanInput } from "@/lib/fiat-amount";
import { useTx } from "@/lib/v1d/use-v1d";
import { useRampSession } from "@/lib/ramp-auth";
import {
  dealLink,
  disputeLink,
  downloadEvidenceFile,
  tomanCall,
  useDispute,
  useSplitSigner,
  type DisputeListItem,
  type DisputeView,
  type DisputeWho,
  type PartState,
  type Silence,
} from "@/lib/toman/api";
import { TOMAN_ESCROW_ADDRESS } from "@/lib/toman/flag";

const REASONS = [1, 2, 3, 4] as const;
/** The banks' own (Persian) names for a payment's number, as the payer picked one. */
const CODE_LABELS = ["کد پیگیری", "شماره ارجاع", "شماره مرجع", "کد رهگیری"] as const;
const box = "flex flex-col gap-sm rounded-md border border-border p-md";

function useRun() {
  const errorText = useTomanErrorText();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(f: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await f();
      await qc.invalidateQueries({ queryKey: ["toman"] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

/** Draws a judge's address (the desk page only). */
type JudgeAddress = (address: string) => ReactNode;

/** An escrow deadline as local time: the escrow's clock may differ from the phone's. */
const localTime = (v: DisputeView, at: number) => Math.floor(Date.now() / 1000) + (at - v.chainNow);

function readFile(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

/** A list of disputes (the member's, or the ones a desk judges). */
export function DisputeList({ items, desk = false }: { items: DisputeListItem[]; desk?: boolean }) {
  const t = useTranslations("toman.dispute");
  const locale = useLocale();
  if (!items.length) return <p className="text-sm text-muted">{t("none")}</p>;
  return (
    <ul className="divide-y divide-border rounded-lg bg-surface shadow-card">
      {items.map((d) => (
        <li key={`${d.dealId}-${d.partId}`}>
          <Link
            to={disputeLink(d.dealId, d.partId, desk)}
            className="flex flex-wrap items-center justify-between gap-sm p-md text-sm"
            data-testid="dispute-item"
            data-deal={d.dealId}
            data-part={d.partId}
            data-state={d.state}
            data-role={d.role}
          >
            <span className="min-w-0">
              <span className="block font-medium text-foreground">
                {t(`flow.${d.flow}`)} · {t("partN", { n: d.partId + 1 })}
              </span>
              <span className="block text-xs text-muted">
                {t(`as.${d.role}`)} · {new Date(d.disputedAt * 1000).toLocaleDateString(locale, { day: "numeric", month: "short" })}
              </span>
            </span>
            <span className="flex flex-col items-end gap-xs">
              {d.toman ? (
                <span className="font-semibold">
                  <Toman value={d.toman} />
                </span>
              ) : null}
              <StateBadge state={d.state} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function StateBadge({ state, counted = false }: { state: PartState; counted?: boolean }) {
  const t = useTranslations("toman.dispute.state");
  const tone = state === "sent" || counted ? "bg-surface-alt text-foreground" : state === "closed" || state === "confirmed" ? "bg-success/10 text-success" : "bg-danger/10 text-danger";
  return (
    <span className={`self-start rounded-full px-sm py-xs text-xs ${tone}`} data-testid="dispute-state" data-state={state}>
      {t(counted ? "counted" : state)}
    </span>
  );
}

/** How the screen names a side: "the customer", "the representative", "the sarraf" (or "you"). */
function useWho(v: DisputeView) {
  const t = useTranslations("toman.dispute");
  return (who: DisputeWho, side?: "payer" | "confirmer") => (side && v.side === side ? t("you") : t(`who.${who}`));
}

function Summary({ v }: { v: DisputeView }) {
  const t = useTranslations("toman.dispute");
  const locale = useLocale();
  const who = useWho(v);
  const other = v.side === "payer" ? v.sides.confirmer : v.sides.payer;
  const otherName = other === "customer" ? (v.customer.name ?? (v.customer.handle ? `@${v.customer.handle}` : null)) : other === "sarraf" ? v.sarraf.name : (v.representative.name ?? (v.representative.handle ? `@${v.representative.handle}` : null));
  return (
    <div className="flex flex-col gap-xs text-sm" data-testid="dispute-summary">
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <span className="font-medium text-foreground">
          {t(`flow.${v.flow}`)} · {t("partOf", { n: v.partId + 1, m: v.parts })}
        </span>
        <StateBadge state={v.state} counted={v.counted} />
      </div>
      {v.toman ? (
        <p className="flex flex-wrap justify-between gap-sm">
          <span className="text-muted">{t("toman")}</span>
          <span className="font-bold text-foreground">
            <Toman value={v.toman} testId="dispute-toman" />
          </span>
        </p>
      ) : null}
      <p className="flex flex-wrap justify-between gap-sm">
        <span className="text-muted">{t("held")}</span>
        <Usdt value={v.usdt} />
      </p>
      <p className="text-foreground">{v.role === "judge" ? t("youJudge") : v.role === "sarraf" ? t("yourDeal") : v.side === "payer" ? t("youPay", { who: t(`who.${v.sides.confirmer}`) }) : t("youReceive", { who: t(`who.${v.sides.payer}`) })}</p>
      {v.side && otherName ? (
        <p className="text-xs text-muted">
          {t("otherSide")}{" "}
          <bdi dir="auto" className="font-semibold text-foreground">
            {otherName}
          </bdi>
        </p>
      ) : null}
      {v.reason !== null ? (
        <p className="text-xs text-muted" data-testid="dispute-reason" data-reason={v.reason}>
          {t(`reason.r${v.reason}`)}
          {v.openedBy === "me" ? ` · ${t("openedByYou")}` : v.openedBy === "other" ? ` · ${t("openedByOther")}` : v.openedBy === "owner" ? ` · ${t("openedByOwner")}` : ""}
          {v.disputedAt ? ` · ${new Date(localTime(v, v.disputedAt) * 1000).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}
        </p>
      ) : null}
      <p className="text-xs text-muted">{t("whoGets", { payee: who(v.sides.payee), owner: who(v.sides.owner) })}</p>
    </div>
  );
}

/** The parties as the judge (and the deal's sarraf) see them: checked names. */
function Parties({ v }: { v: DisputeView }) {
  const t = useTranslations("toman.dispute");
  const locale = useLocale();
  const c = v.customer;
  return (
    <div className="flex flex-col gap-xs rounded-md bg-surface-alt p-md text-sm" data-testid="dispute-parties">
      <p>
        <span className="text-muted">{t("party.customer")}: </span>
        <bdi dir="auto" className="font-semibold">
          {c.name ?? (c.handle ? `@${c.handle}` : "—")}
        </bdi>
      </p>
      {c.checked ? (
        <p className="text-xs text-muted">{t("checkedBy", { sarraf: c.checked.by ?? "—", when: new Date(c.checked.at * 1000).toLocaleDateString(locale) })}</p>
      ) : (
        <p className="text-xs text-danger">{t("notChecked")}</p>
      )}
      <p>
        <span className="text-muted">{v.representative.isSarraf ? t("party.sarraf") : t("party.representative")}: </span>
        <bdi dir="auto" className="font-semibold">
          {v.representative.isSarraf ? (v.sarraf.name ?? "—") : (v.representative.name ?? (v.representative.handle ? `@${v.representative.handle}` : "—"))}
        </bdi>
      </p>
      {!v.representative.isSarraf ? (
        <p className="text-xs text-muted">
          {t("ofSarraf")} <bdi dir="auto">{v.sarraf.name ?? "—"}</bdi>
        </p>
      ) : null}
    </div>
  );
}

/** "There is a problem": the warning both sides read first, the reason, an optional photo, then dispute() on chain. */
function OpenDispute({ v, refresh }: { v: DisputeView; refresh: () => Promise<unknown> }) {
  const t = useTranslations("toman.dispute");
  const tx = useTx();
  const { busy, error, run } = useRun();
  const [reason, setReason] = useState<number | null>(null);
  const [ok, setOk] = useState(false);
  const [image, setImage] = useState<string | null>(null);
  async function open() {
    if (!reason) return;
    let hash: Hex = zeroHash;
    if (image) hash = (await tomanCall<{ hash: Hex }>(`/toman/disputes/${v.dealId}/${v.partId}/evidence`, { image })).hash;
    const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "dispute", args: [BigInt(v.dealId), BigInt(v.partId), reason, hash] });
    if (h) await refresh();
  }
  return (
    <div className={box} data-testid="dispute-open">
      <p className="text-sm font-semibold text-foreground">{t("whatsWrong")}</p>
      <div className="flex flex-col gap-xs" role="radiogroup">
        {REASONS.map((r) => (
          <label key={r} className="flex items-center gap-sm text-sm">
            <input type="radio" name="reason" className="size-5" data-testid={`dispute-reason-${r}`} checked={reason === r} onChange={() => setReason(r)} />
            <span>{t(`reason.r${r}`)}</span>
          </label>
        ))}
      </div>
      <PhotoPick value={image} onChange={setImage} testId="dispute-photo" />
      <p className="text-xs text-muted">{t("photoHint")}</p>
      <LegalNote />
      <label className="flex items-start gap-sm text-sm">
        <input type="checkbox" className="mt-1 size-5" data-testid="dispute-understand" checked={ok} onChange={(e) => setOk(e.target.checked)} />
        <span>{t("understand")}</span>
      </label>
      <button type="button" className={btnCls} data-testid="dispute-go" disabled={busy || !reason || !ok || tx.state.status === "pending"} onClick={() => run(open)}>
        {t("openButton")}
      </button>
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** What happens if nobody decides: said to both sides before the first step, and kept on screen. */
function LegalNote() {
  const t = useTranslations("toman.dispute");
  return (
    <div className="rounded-md bg-danger/10 p-md text-sm text-danger" data-testid="dispute-legal">
      {t("legal")}
    </div>
  );
}

function PhotoPick({ value, onChange, testId }: { value: string | null; onChange: (v: string | null) => void; testId: string }) {
  const t = useTranslations("toman.dispute");
  const [tooBig, setTooBig] = useState(false);
  return (
    <div className="flex flex-col gap-sm">
      <label className={`${btn2Cls} cursor-pointer text-center`}>
        {value ? t("photoAgain") : t("photo")}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          data-testid={`${testId}-file`}
          className="sr-only"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            setTooBig(false);
            if (!f) return onChange(null);
            if (f.size > 3 * 1024 * 1024) return setTooBig(true);
            onChange(await readFile(f));
          }}
        />
      </label>
      {tooBig ? <p className="text-xs text-danger">{t("tooBig")}</p> : null}
      {value ? <img src={value} alt={t("photoAlt")} className="max-h-48 rounded-md object-contain" /> : null}
    </div>
  );
}

/** Deadlines and the judges: who decides now, who next; a side may refuse one judge in the first 24 hours. */
function Judges({ v, refresh, judgeAddress }: { v: DisputeView; refresh: () => Promise<unknown>; judgeAddress?: JudgeAddress }) {
  const t = useTranslations("toman.dispute");
  const tx = useTx();
  const { busy, error, run } = useRun();
  const now = v.chainNow;
  async function refuse(slot: 1 | 2) {
    const c = v.refuseCalls?.find((x) => x.slot === slot);
    if (!c) return;
    const { args } = decodeFunctionData({ abi: tomanEscrowAbi, data: c.data });
    // Always to our own escrow: the server only supplies the (encoded) judge to refuse.
    if (c.to.toLowerCase() !== TOMAN_ESCROW_ADDRESS.toLowerCase()) return;
    const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "refuseJudge", args: args as readonly unknown[] });
    if (h) await refresh();
  }
  async function draw() {
    const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "drawJudges", args: [BigInt(v.dealId), BigInt(v.partId)] });
    if (h) await refresh();
  }
  return (
    <div className={box} data-testid="dispute-judges">
      {v.evidenceUntil && now < v.evidenceUntil ? (
        <p className="text-sm text-muted">
          {t("evidenceUntil")} <Until at={localTime(v, v.evidenceUntil)} />
        </p>
      ) : null}
      <p className="text-sm font-semibold text-foreground">{t("judges")}</p>
      {v.judges.length === 0 ? <p className="text-sm text-muted">{v.drawPending ? t("drawing") : t("noJudges")}</p> : null}
      <ul className="flex flex-col gap-sm">
        {v.judges.map((j) => (
          <li key={j.slot} className="flex flex-col gap-xs text-sm" data-testid="dispute-judge" data-slot={j.slot} data-turn={j.turn} data-me={j.isMe ? "1" : "0"}>
            <span>
              <span className="text-muted">{t("judgeN", { n: j.slot })}: </span>
              <bdi dir="auto" className="font-semibold">
                {j.isMe ? t("you") : (j.name ?? "—")}
              </bdi>
              {j.address ? judgeAddress?.(j.address) : null}
            </span>
            <span className="text-xs text-muted">
              {j.turn === "now" ? (
                <>
                  {t("turnNow")} <Until at={localTime(v, j.until)} />
                </>
              ) : j.turn === "later" ? (
                <>
                  {j.slot === 1 ? t("turnFirst") : t("turnLater")} <Until at={localTime(v, j.from)} />
                </>
              ) : (
                t("turnOver")
              )}
            </span>
            {v.can.refuse && !j.isMe ? (
              <button type="button" className={`${btn2Cls} self-start`} data-testid={`dispute-refuse-${j.slot}`} disabled={busy || tx.state.status === "pending"} onClick={() => run(() => refuse(j.slot))}>
                {t("refuse")}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {v.side ? <p className="text-xs text-muted">{t("refuseHint")}</p> : null}
      {v.refused.byMe ? <p className="text-xs text-muted">{t("refusedByMe", { name: v.refused.byMe })}</p> : null}
      {v.refused.byOther ? <p className="text-xs text-muted">{t("refusedByOther", { name: v.refused.byOther })}</p> : null}
      {v.can.draw && v.side ? (
        <button type="button" className={btn2Cls} data-testid="dispute-draw" disabled={busy || tx.state.status === "pending"} onClick={() => run(draw)}>
          {t("draw")}
        </button>
      ) : null}
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** The receipts and everything both sides added; a side adds more in the first 24 hours. */
function Evidence({ v, refresh }: { v: DisputeView; refresh: () => Promise<unknown> }) {
  const t = useTranslations("toman.dispute");
  const codeLabel = (l: string) => {
    const i = CODE_LABELS.indexOf(l as (typeof CODE_LABELS)[number]);
    return i < 0 ? l : t(`codeLabel.c${i}` as "codeLabel.c0");
  };
  const locale = useLocale();
  const who = useWho(v);
  const tx = useTx();
  const { busy, error, run } = useRun();
  const [image, setImage] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const when = (at: number) => new Date(localTime(v, at) * 1000).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  async function add() {
    const body = image ? { image } : { text: note.trim() };
    const { hash } = await tomanCall<{ hash: Hex }>(`/toman/disputes/${v.dealId}/${v.partId}/evidence`, body);
    const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "addEvidence", args: [BigInt(v.dealId), BigInt(v.partId), hash] });
    if (h) {
      setImage(null);
      setNote("");
      await refresh();
    }
  }
  const sideName = (s: "payer" | "confirmer" | null) => (s === null ? "—" : who(s === "payer" ? v.sides.payer : v.sides.confirmer, s));
  return (
    <div className={box} data-testid="dispute-evidence">
      <p className="text-sm font-semibold text-foreground">{t("evidence")}</p>
      {v.receipts.map((r) => (
        <div key={`r${r.n}`} className="flex flex-col gap-xs rounded-md bg-surface-alt p-sm" data-testid="dispute-receipt">
          <p className="text-xs text-muted">
            {t("receiptFrom", { who: who(r.by, v.sides.payer === r.by ? "payer" : "confirmer") })} · {when(r.at)}
          </p>
          {r.code ? (
            <p className="text-sm">
              <span className="text-muted">{codeLabel(r.codeLabel ?? "")}: </span>
              <bdi dir="ltr" className="font-mono font-semibold">
                {r.code}
              </bdi>
            </p>
          ) : null}
          {r.hasImage ? <ReceiptImage path={`/toman/disputes/${v.dealId}/${v.partId}/receipt/${r.n}`} alt={t("receiptAlt")} /> : null}
        </div>
      ))}
      {v.evidence.length === 0 && v.receipts.length === 0 ? <p className="text-sm text-muted">{t("noEvidence")}</p> : null}
      {v.evidence.map((e) => (
        <div key={e.id} className="flex flex-col gap-xs rounded-md bg-surface-alt p-sm" data-testid="dispute-evidence-item" data-kind={e.kind} data-side={e.side ?? ""} data-on-chain={e.onChain ? "1" : "0"}>
          <p className="text-xs text-muted">
            {t("evidenceFrom", { who: sideName(e.side) })} · {when(e.at)}
            {!e.onChain ? ` · ${t("notSent")}` : ""}
          </p>
          {e.kind === "note" ? (
            <p className="whitespace-pre-wrap text-sm text-foreground" dir="auto">
              {e.text}
            </p>
          ) : e.hasImage ? (
            <ReceiptImage path={`/toman/disputes/${v.dealId}/${v.partId}/evidence/${e.id}`} alt={t("photoAlt")} />
          ) : null}
        </div>
      ))}
      {v.foreignEvidence > 0 ? <p className="text-xs text-muted">{t("foreign", { n: v.foreignEvidence })}</p> : null}
      {v.can.addEvidence ? (
        <div className="flex flex-col gap-sm border-t border-border pt-sm" data-testid="dispute-add">
          <p className="text-sm font-medium text-foreground">{t("addEvidence")}</p>
          <PhotoPick value={image} onChange={setImage} testId="dispute-add-photo" />
          {!image ? (
            <textarea
              className={`${inputCls} min-h-[88px]`}
              dir="auto"
              data-testid="dispute-add-note"
              maxLength={2000}
              value={note}
              placeholder={t("notePlaceholder")}
              aria-label={t("note")}
              onChange={(e) => setNote(e.target.value)}
            />
          ) : null}
          <button type="button" className={btnCls} data-testid="dispute-add-go" disabled={busy || (!image && note.trim().length < 3) || tx.state.status === "pending"} onClick={() => run(add)}>
            {t("send")}
          </button>
          <TxStatus state={tx.state} />
          {error ? <Msg tone="danger">{error}</Msg> : null}
        </div>
      ) : v.side && (v.state === "disputed" || v.state === "undecided") ? (
        <p className="text-xs text-muted">{t("evidenceClosed")}</p>
      ) : null}
    </div>
  );
}

/** "How much toman arrived" → the hawala to the payee (proportional, rounded down); the rest goes back. */
function ArrivedPicker({ v, value, onChange, testId }: { v: DisputeView; value: { mode: "all" | "none" | "part"; toman: string }; onChange: (x: { mode: "all" | "none" | "part"; toman: string }) => void; testId: string }) {
  const t = useTranslations("toman.dispute");
  const who = useWho(v);
  const toPayee = toPayeeOf(v, value);
  const amount = BigInt(v.usdt);
  return (
    <div className="flex flex-col gap-sm">
      {(["all", "none", "part"] as const).map((m) => (
        <label key={m} className="flex items-center gap-sm text-sm">
          <input type="radio" className="size-5" name={testId} data-testid={`${testId}-${m}`} checked={value.mode === m} onChange={() => onChange({ ...value, mode: m })} />
          <span>{t(`arrived.${m}`)}</span>
        </label>
      ))}
      {value.mode === "part" ? (
        <input
          inputMode="numeric"
          dir="ltr"
          className={inputCls}
          data-testid={`${testId}-toman`}
          value={value.toman}
          placeholder={t("arrivedToman")}
          aria-label={t("arrivedToman")}
          onChange={(e) => onChange({ ...value, toman: e.target.value })}
        />
      ) : null}
      {toPayee !== null ? (
        <div className="flex flex-col gap-xs rounded-md bg-surface-alt p-sm text-sm" data-testid={`${testId}-result`} data-to-payee={toPayee.toString()}>
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("gets", { who: who(v.sides.payee) })}</span>
            <Usdt value={toPayee} />
          </p>
          <p className="flex flex-wrap justify-between gap-sm">
            <span className="text-muted">{t("back", { who: who(v.sides.owner) })}</span>
            <Usdt value={amount - toPayee} />
          </p>
        </div>
      ) : null}
    </div>
  );
}

function toPayeeOf(v: DisputeView, x: { mode: "all" | "none" | "part"; toman: string }): bigint | null {
  const amount = BigInt(v.usdt);
  if (x.mode === "all") return amount;
  if (x.mode === "none") return 0n;
  const typed = parseTomanInput(x.toman);
  if (!typed || !v.toman) return null;
  const arrived = BigInt(typed);
  if (arrived > BigInt(v.toman)) return null;
  return toPayeeFor(amount, BigInt(v.toman), arrived);
}

/** The judge whose turn it is: the division and the written reason (its fingerprint goes on chain with it). */
function Decide({ v, refresh }: { v: DisputeView; refresh: () => Promise<unknown> }) {
  const t = useTranslations("toman.dispute");
  const tx = useTx();
  const { busy, error, run } = useRun();
  const [x, setX] = useState<{ mode: "all" | "none" | "part"; toman: string }>({ mode: "all", toman: "" });
  const [text, setText] = useState("");
  const me = v.judges.find((j) => j.isMe);
  if (!v.can.decide) {
    if (v.state !== "disputed" || !me) return null;
    return (
      <p className="text-sm text-muted" data-testid="dispute-not-your-turn">
        {me.turn === "later" ? (
          <>
            {t("yourTurnFrom")} <Until at={localTime(v, me.from)} />
          </>
        ) : me.turn === "over" ? (
          t("yourTurnOver")
        ) : (
          t("yourTurnSoon")
        )}
      </p>
    );
  }
  const toPayee = toPayeeOf(v, x);
  async function decide() {
    if (toPayee === null) return;
    const r = await tomanCall<{ reasonHash: Hex }>(`/toman/disputes/${v.dealId}/${v.partId}/decision`, { toPayee: toPayee.toString(), text: text.trim() });
    const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: "decide", args: [BigInt(v.dealId), BigInt(v.partId), toPayee, r.reasonHash] });
    if (h) await refresh();
  }
  const turn = v.judges.find((j) => j.isMe);
  return (
    <div className={box} data-testid="dispute-decide">
      <p className="text-sm font-semibold text-foreground">{t("decideTitle")}</p>
      {turn ? (
        <p className="text-xs text-muted">
          {t("decideBy")} <Until at={localTime(v, turn.until)} />
        </p>
      ) : null}
      <p className="text-xs text-muted">{t("decideHint")}</p>
      <ArrivedPicker v={v} value={x} onChange={setX} testId="decide" />
      <textarea
        className={`${inputCls} min-h-[120px]`}
        dir="auto"
        data-testid="decide-reason"
        maxLength={2000}
        value={text}
        placeholder={t("reasonPlaceholder")}
        aria-label={t("reasonLabel")}
        onChange={(e) => setText(e.target.value)}
      />
      <p className="text-xs text-muted">{t("reasonHint")}</p>
      <button type="button" className={btnCls} data-testid="decide-go" disabled={busy || toPayee === null || text.trim().length < 10 || tx.state.status === "pending"} onClick={() => run(decide)}>
        {t("decide")}
      </button>
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** Both sides sign the same split: one signs and shares, the other accepts it on chain. */
function Split({ v, refresh }: { v: DisputeView; refresh: () => Promise<unknown> }) {
  const t = useTranslations("toman.dispute");
  const nf = new Intl.NumberFormat([useLocale(), "en-US"]);
  const sign = useSplitSigner();
  const session = useRampSession();
  const tx = useTx();
  const { busy, error, run } = useRun();
  const [x, setX] = useState<{ mode: "all" | "none" | "part"; toman: string }>({ mode: "part", toman: "" });
  const toPayee = toPayeeOf(v, x);
  const theirs = v.offers.theirs;
  const tomanFor = (p: string) => (v.toman ? (BigInt(p) * BigInt(v.toman)) / BigInt(v.usdt) : null);
  async function accept() {
    if (!theirs) return;
    const payerSig = v.side === "payer" ? "0x" : theirs.signature;
    const confirmerSig = v.side === "confirmer" ? "0x" : theirs.signature;
    const h = await tx.send({
      address: TOMAN_ESCROW_ADDRESS,
      abi: tomanEscrowAbi,
      functionName: "splitBySignatures",
      args: [BigInt(v.dealId), BigInt(v.partId), BigInt(theirs.toPayee), payerSig, confirmerSig],
    });
    if (h) await refresh();
  }
  return (
    <div className={box} data-testid="dispute-split">
      <p className="text-sm font-semibold text-foreground">{t("splitTitle")}</p>
      <p className="text-xs text-muted">{t("splitHint")}</p>
      {theirs ? (
        <div className="flex flex-col gap-sm rounded-md bg-surface-alt p-sm" data-testid="split-theirs" data-to-payee={theirs.toPayee}>
          <p className="text-sm text-foreground">{t("theirSplit", { toman: nf.format(tomanFor(theirs.toPayee) ?? 0n) })}</p>
          <p className="flex flex-wrap justify-between gap-sm text-sm">
            <span className="text-muted">{t("gets", { who: t(`who.${v.sides.payee}`) })}</span>
            <Usdt value={theirs.toPayee} />
          </p>
          <button type="button" className={btnCls} data-testid="split-accept" disabled={busy || tx.state.status === "pending"} onClick={() => run(accept)}>
            {t("splitAccept")}
          </button>
        </div>
      ) : null}
      {v.offers.mine ? (
        <p className="text-sm text-muted" data-testid="split-mine" data-to-payee={v.offers.mine.toPayee}>
          {t("mySplit", { toman: nf.format(tomanFor(v.offers.mine.toPayee) ?? 0n) })}
        </p>
      ) : null}
      <ArrivedPicker v={v} value={x} onChange={setX} testId="split" />
      <button
        type="button"
        className={btn2Cls}
        data-testid="split-sign"
        disabled={busy || toPayee === null}
        onClick={() => run(() => session.wrap(() => sign(v.dealId, v.partId, toPayee!, TOMAN_ESCROW_ADDRESS)).then(refresh))}
      >
        {t("splitSign")}
      </button>
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** Either side can always give way alone: the payer sends the hawala back, the receiver confirms. */
function GiveWay({ v, refresh }: { v: DisputeView; refresh: () => Promise<unknown> }) {
  const t = useTranslations("toman.dispute");
  const who = useWho(v);
  const tx = useTx();
  const { busy, error, run } = useRun();
  const [sure, setSure] = useState(false);
  const ret = v.can.giveWay === "return";
  async function go() {
    const h = await tx.send({ address: TOMAN_ESCROW_ADDRESS, abi: tomanEscrowAbi, functionName: ret ? "returnToOwner" : "confirm", args: [BigInt(v.dealId), BigInt(v.partId)] });
    if (h) await refresh();
  }
  return (
    <div className={box} data-testid="dispute-give-way" data-kind={v.can.giveWay}>
      <p className="text-sm font-semibold text-foreground">{t("giveWayTitle")}</p>
      <p className="text-xs text-muted">{ret ? t("giveWayReturn", { owner: who(v.sides.owner) }) : t("giveWayConfirm", { payee: who(v.sides.payee) })}</p>
      <label className="flex items-start gap-sm text-sm">
        <input type="checkbox" className="mt-1 size-5" data-testid="give-way-sure" checked={sure} onChange={(e) => setSure(e.target.checked)} />
        <span>{t("sure")}</span>
      </label>
      <button type="button" className={btn2Cls} data-testid="give-way-go" disabled={busy || !sure || tx.state.status === "pending"} onClick={() => run(go)}>
        {ret ? t("giveWayReturnBtn") : t("giveWayConfirmBtn")}
      </button>
      <TxStatus state={tx.state} />
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

function Result({ v }: { v: DisputeView }) {
  const t = useTranslations("toman.dispute");
  const who = useWho(v);
  const r = v.result!;
  const silent = r.by === "paid" && v.steps.some((s) => s.kind === "received-by-silence");
  return (
    <div className="flex flex-col gap-sm rounded-md bg-success/10 p-md text-sm" data-testid="dispute-result" data-by={r.by} data-to-payee={r.toPayee} data-to-owner={r.toOwner}>
      <p className="font-semibold text-foreground">{t(`result.${silent ? "silence" : r.by}`)}</p>
      <p className="flex flex-wrap justify-between gap-sm">
        <span className="text-muted">{t("got", { who: who(v.sides.payee) })}</span>
        <Usdt value={r.toPayee} />
      </p>
      <p className="flex flex-wrap justify-between gap-sm">
        <span className="text-muted">{t("back", { who: who(v.sides.owner) })}</span>
        <Usdt value={r.toOwner} />
      </p>
      {r.reason ? (
        <div className="flex flex-col gap-xs">
          <p className="text-xs text-muted">{t("judgeReason")}</p>
          <p className="whitespace-pre-wrap text-foreground" dir="auto" data-testid="dispute-judge-reason">
            {r.reason}
          </p>
        </div>
      ) : null}
      {r.by === "judge1" || r.by === "judge2" ? <p className="text-xs text-muted">{t("finalInApp")}</p> : null}
    </div>
  );
}

function PdfButton({ v }: { v: DisputeView }) {
  const t = useTranslations("toman.dispute");
  const session = useRampSession();
  const { busy, error, run } = useRun();
  return (
    <div className="flex flex-col gap-xs">
      <button type="button" className={btn2Cls} data-testid="dispute-pdf" disabled={busy} onClick={() => run(() => session.wrap(() => downloadEvidenceFile(v.dealId, v.partId)))}>
        {t("pdf")}
      </button>
      <p className="text-xs text-muted">{t("pdfHint")}</p>
      {error ? <Msg tone="danger">{error}</Msg> : null}
    </div>
  );
}

/** One part's dispute, for whichever side (or judge) is looking. */
export function DisputeScreen({ dealId, partId, judgeAddress }: { dealId: string; partId: number; judgeAddress?: JudgeAddress }) {
  const t = useTranslations("toman.dispute");
  const q = useDispute(dealId, partId);
  const qc = useQueryClient();
  const v = q.data;
  async function refresh() {
    await tomanCall(`/toman/disputes/${dealId}/${partId}/sync`, {}).catch(() => {});
    await qc.invalidateQueries({ queryKey: ["toman"] });
  }
  if (q.isLoading) return <p className="text-sm text-muted">…</p>;
  if (!v) return <Msg tone="danger">{t("notFound")}</Msg>;
  const inDispute = v.state === "disputed" || v.state === "undecided";
  const desk = v.role === "judge" || v.role === "sarraf";
  // Still open to "not received": marked sent, or counted as received and not paid out yet.
  const silence: Silence | null =
    v.state === "sent" && v.confirmBy && v.onSilence
      ? { releaseAt: localTime(v, v.confirmBy), onSilence: v.onSilence, paused: !!v.paused }
      : v.counted
        ? { releaseAt: 0, onSilence: "release", paused: false, counted: true }
        : null;
  // A customer buys this sarraf's hawala, and its representative is the one to answer.
  const owner = v.role === "sarraf" && v.can.dispute;
  return (
    <div className="flex flex-col gap-md" data-testid="dispute" data-state={v.state} data-role={v.role} data-deal={v.dealId} data-part={v.partId}>
      <Summary v={v} />
      {desk ? <Parties v={v} /> : null}
      <SilenceNote silence={silence} mine={v.role === "confirmer"} owner={owner} />
      {v.role === "payer" ? <ReleaseNow silence={silence} parts={[v]} onDone={refresh} /> : null}
      {v.state === "sent" ? <UsuallyAnswers speed={v.usuallyAnswers} /> : null}
      {v.state === "sent" && v.role === "confirmer" ? (
        <Link to={dealLink(v.flow, v.ref, v.sides.confirmer)} className={`${btnCls} text-center`} data-testid="dispute-arrived">
          {t("arrivedOpen")}
        </Link>
      ) : null}
      {v.can.dispute && v.role !== "payer" ? <NotReceived parts={[v]} owner={owner} onDone={refresh} /> : null}
      {/* With a reason and a photo: the two sides, who can add evidence. */}
      {v.can.dispute && v.side ? <OpenDispute v={v} refresh={refresh} /> : null}
      {v.state === "undecided" ? (
        <Msg tone="danger">
          <span data-testid="dispute-undecided">{t("undecided")}</span>
        </Msg>
      ) : null}
      {v.state === "disputed" ? <Judges v={v} refresh={refresh} judgeAddress={judgeAddress} /> : null}
      {v.result ? <Result v={v} /> : null}
      <Decide v={v} refresh={refresh} />
      {inDispute || v.disputedAt || desk ? <Evidence v={v} refresh={refresh} /> : null}
      {v.can.split ? <Split v={v} refresh={refresh} /> : null}
      {v.can.giveWay ? <GiveWay v={v} refresh={refresh} /> : null}
      {v.state === "disputed" && v.side ? <LegalNote /> : null}
      {v.can.pdf ? <PdfButton v={v} /> : null}
    </div>
  );
}
