"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatIou } from "@dovizir/sdk";
import { useQueryClient } from "@tanstack/react-query";
import { dropSealed, type SealedItem, type SealedStatus } from "@/lib/sealed/pending";
import { useSealed, useTakeBack } from "@/lib/sealed/use-sealed";

/** One payment on its way, in words; with the button to take it back once that is allowed. */
export function SealedPaymentView({ item, status, state, onTakeBack, onSeen }: {
  item: SealedItem;
  status: SealedStatus;
  state: "idle" | "busy" | "error";
  onTakeBack: () => void;
  onSeen: () => void;
}) {
  const t = useTranslations("sealed");
  const locale = useLocale();
  return (
    <div data-testid="sealed-payment" data-status={status.kind} className="flex flex-col gap-sm rounded-md bg-surface p-lg text-sm text-foreground shadow-sm">
      <p dir="ltr" className="font-bold">{formatIou(BigInt(item.amount))} USDT{item.handle ? ` → @${item.handle}` : ""}</p>
      <p role="status">
        {status.kind === "waiting"
          ? t("waiting", { time: new Date(status.refundAt * 1000).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) })
          : t(status.kind)}
      </p>
      {status.kind === "due" && (
        <button type="button" data-testid="sealed-take-back" disabled={state === "busy"} onClick={onTakeBack} className="rounded-pill bg-primary py-md font-bold text-primary-foreground disabled:opacity-50">
          {state === "busy" ? "…" : t("takeBack")}
        </button>
      )}
      {status.kind === "due" && state === "error" && <p className="text-danger">{t("takeBackFailed")}</p>}
      {status.kind === "returned" && (
        <button type="button" onClick={onSeen} className="self-start rounded-pill border border-primary px-lg py-xs font-medium text-primary">
          {t("seen")}
        </button>
      )}
    </div>
  );
}

/** Payments that have not arrived yet, or came back. Nothing otherwise. `sending`:
 *  the one just sent, before the contract shows it; on Home that may also be a
 *  payment the person cancelled, so it stays hidden there. */
export function SealedPayments({ sending = false }: { sending?: boolean }) {
  const qc = useQueryClient();
  const { me, rows, refetch } = useSealed();
  const back = useTakeBack();
  const open = rows.filter((r) => r.status.kind !== "delivered" && (sending || r.status.kind !== "sending"));
  if (!me || open.length === 0) return null;
  return (
    <section className="flex flex-col gap-sm" data-testid="sealed-payments">
      {open.map(({ item, status }) => (
        <SealedPaymentView
          key={item.seal}
          item={item}
          status={status}
          state={back.state}
          onTakeBack={async () => {
            await back.takeBack(item);
            await refetch();
            void qc.invalidateQueries({ queryKey: ["activity"] });
          }}
          onSeen={() => {
            dropSealed(me, item.seal);
            void refetch();
          }}
        />
      ))}
    </section>
  );
}
