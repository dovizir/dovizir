/**
 * Decide and sign, in three steps: pick (and give a reason where one is due);
 * the chain is read and one sentence says what will happen; on the signature the
 * chain is read again, and if anything moved the new sentence comes first.
 */
import { useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { useAccount, usePublicClient } from "wagmi";
import { getChainId, type MaintainerDecision } from "@dovizir/sdk";
import { Field, Msg, TxStatus, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { HoldButton } from "@/components/maintainer/hold-button";
import { useShopNote } from "@/lib/shop/api";
import { SHOP_ESCROW_ADDRESS } from "@/lib/shop/flag";
import { short, useTx, useV1 } from "@/lib/v1d/use-v1d";
import { useInboxActions } from "@/lib/maintainer/api";
import { actionsFor, MAX_REASON, planAction, withReasonHash, type ActionSpec, type GivenVersion, type Plan } from "@/lib/maintainer/actions";
import { hawala, useWhen } from "./words";

const LOOK = {
  primary: btnCls,
  plain: btn2Cls,
  danger: "rounded-md border border-danger px-lg py-sm text-sm font-semibold text-danger disabled:opacity-50",
};

interface Chosen {
  spec: ActionSpec;
  /** The decision as it was when the button was pressed. */
  d: MaintainerDecision;
  plan: Plan | null;
  changed?: boolean;
}

export function ActionButtons({ d, online, given, onSigning, onApproved }: { d: MaintainerDecision; online: boolean; given?: GivenVersion; onSigning?: () => void; onApproved?: () => void }) {
  const t = useTranslations("maintainer.act");
  const { address } = useAccount();
  const pc = usePublicClient();
  const a = useV1();
  const note = useShopNote();
  const { refresh } = useInboxActions();
  // By decision, not by button: its actions exclude one another.
  const tx = useTx(`decision.${d.id}`, () => void refresh());
  const onItsWay = tx.state.status === "pending" && !!tx.state.hash;
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [reason, setReason] = useState("");
  const [part, setPart] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"unreadable" | "noteFailed" | null>(null);

  const contracts = {
    sarrafRegistry: a.sarrafRegistry,
    shopEscrow: SHOP_ESCROW_ADDRESS,
    costTreasury: a.costTreasury,
    protocolGuard: a.protocolGuard,
  };
  const read = (c: Pick<Chosen, "d" | "spec">, signing = false) => planAction(pc!, contracts, address!, c.d, c.spec, { reason, part, given, signing });

  async function look(c: Chosen) {
    setBusy(true);
    setProblem(null);
    try {
      setChosen({ ...c, plan: await read(c), changed: false });
    } catch {
      setChosen({ ...c, plan: null });
      setProblem("unreadable");
    }
    setBusy(false);
  }

  function pick(spec: ActionSpec) {
    tx.reset();
    setReason("");
    setPart("");
    setProblem(null);
    const c = { spec, d, plan: null };
    setChosen(c);
    if (!spec.reason && !spec.part) void look(c);
  }

  async function sign() {
    const c = chosen;
    if (!c?.plan?.ok || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const fresh = await read(c, true);
      if (!fresh.ok || fresh.basis !== c.plan.basis) {
        setChosen({ ...c, plan: fresh, changed: true });
        return;
      }
      let request = fresh.request;
      if (c.spec.reason === "private") {
        try {
          request = withReasonHash(request, await note(reason));
        } catch {
          setProblem("noteFailed");
          return;
        }
      }
      // The chain is named, so a wallet on another network refuses.
      const call = { ...request, chainId: getChainId() };
      onSigning?.();
      if (await tx.send(call)) {
        setChosen(null);
        if (c.spec.name === "approveBusiness") onApproved?.();
        void refresh();
      }
    } catch {
      setProblem("unreadable");
    } finally {
      setBusy(false);
    }
  }

  if (onItsWay) return <div data-testid="maintainer-sent"><TxStatus state={tx.state} /></div>;
  if (!chosen)
    return (
      <div className="flex flex-col gap-sm">
        {tx.state.status === "done" ? (
          <div data-testid="maintainer-done"><Msg tone="success">{t("done")}</Msg></div>
        ) : (
          actionsFor(d).map((spec) => (
            <button
              key={spec.name}
              type="button"
              data-testid={`maintainer-${spec.name}`}
              disabled={!online}
              onClick={() => pick(spec)}
              className={`${LOOK[spec.tone]} min-h-[48px] w-full`}
            >
              {t(`button.${spec.name}`)}
            </button>
          ))
        )}
        {tx.state.status === "error" ? <TxStatus state={tx.state} /> : null}
        {!online ? <p className="text-sm text-muted">{t("offline")}</p> : null}
      </div>
    );

  const { spec, plan } = chosen;
  const label = t(`button.${spec.name}`);
  const asks = !!spec.reason || !!spec.part;
  const ready = (!spec.reason || reason.trim() !== "") && (!spec.part || part.trim() !== "");
  const pending = busy || tx.state.status === "pending";
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-md rounded-md border border-border p-md" data-testid="maintainer-panel">
      <p className="text-sm font-semibold text-foreground">{label}</p>
      {asks && !plan ? (
        <form
          className="flex flex-col gap-md"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !pending) void look(chosen);
          }}
        >
          {spec.part ? (
            <Field label={t("part")}>
              <input dir="ltr" inputMode="decimal" autoComplete="off" className={`${inputCls} min-h-[44px]`} data-testid="maintainer-part" value={part} onChange={(e) => setPart(e.target.value)} />
            </Field>
          ) : null}
          {spec.reason ? (
            <>
              <Field label={t("reason")}>
                <textarea dir="auto" rows={3} maxLength={spec.reason === "public" ? MAX_REASON : 2000} className={inputCls} data-testid="maintainer-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              <p className="text-xs text-muted">{t(spec.reason === "public" ? "reasonPublic" : "reasonPrivate")}</p>
            </>
          ) : null}
          <button type="submit" className={`${btnCls} min-h-[48px]`} data-testid="maintainer-next" disabled={!ready || pending}>{t("next")}</button>
        </form>
      ) : null}
      {busy && !plan ? <p className="text-sm text-muted">{t("reading")}</p> : null}
      {plan?.ok ? (
        <>
          {chosen.changed ? <Msg tone="danger">{t("changed")}</Msg> : null}
          <Say plan={plan} />
          {spec.reason ? <p dir="auto" className="whitespace-pre-wrap break-words rounded-md bg-surface-alt p-md text-sm text-muted">{reason.trim()}</p> : null}
          {spec.hold ? (
            <HoldButton label={label} danger={spec.tone === "danger"} disabled={pending || !online} onHeld={() => void sign()} />
          ) : (
            <button type="button" data-testid="maintainer-sign" className={`${btnCls} min-h-[48px]`} disabled={pending || !online} onClick={() => void sign()}>{t("sign")}</button>
          )}
        </>
      ) : plan ? (
        <Blocked plan={plan} />
      ) : null}
      {problem ? <p className="text-sm text-danger" role="status">{t(problem)}</p> : null}
      <TxStatus state={tx.state} />
      <button
        type="button"
        data-testid="maintainer-cancel"
        className={`${btn2Cls} min-h-[44px]`}
        disabled={tx.state.status === "pending"}
        onClick={() => {
          tx.reset();
          // Back to what was typed first, then out.
          if (asks && plan) setChosen({ ...chosen, plan: null, changed: false });
          else setChosen(null);
        }}
      >
        {t("back")}
      </button>
    </div>
  );
}

/** What will happen, in one sentence, from what the chain says now. */
function Say({ plan }: { plan: Extract<Plan, { ok: true }> }) {
  const t = useTranslations("maintainer.say");
  const when = useWhen();
  const dates = Object.fromEntries(Object.entries(plan.dates ?? {}).map(([k, v]) => [k, when(v)]));
  // Short in the sentence; whole below it, unbroken by words, to compare.
  const account = plan.values.who ?? plan.values.to;
  const addr = () => <bdi dir="ltr" className="whitespace-nowrap font-mono text-sm">{short(account)}</bdi>;
  return (
    <div className="flex flex-col gap-sm" data-testid="maintainer-say">
      <p className="text-base leading-relaxed text-foreground">{t.rich(plan.say, { ...plan.values, ...dates, sum: hawala, addr })}</p>
      {account ? <p dir="ltr" className="break-all font-mono text-xs text-muted rtl:text-right">{account}</p> : null}
    </div>
  );
}

function Blocked({ plan }: { plan: Extract<Plan, { ok: false }> }) {
  const t = useTranslations("maintainer.blocked");
  const when = useWhen();
  return <div data-testid="maintainer-blocked"><Msg tone="danger">{t(plan.why, { date: plan.until ? when(plan.until) : "" })}</Msg></div>;
}
