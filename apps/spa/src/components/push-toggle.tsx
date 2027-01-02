"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { useLocaleSwitch } from "@/i18n/provider";
import { dirOf } from "@/i18n/config";
import { useRampSession } from "@/lib/ramp-auth";
import {
  disablePush,
  enablePush,
  MAINTAINER_PUSH_KEYS,
  PUSH_STRING_KEYS,
  pushState,
  syncPushStrings,
  type PushState,
  type PushStrings,
} from "@/lib/push";

/** The locale's notification strings for the service worker. */
function usePushStrings(): PushStrings {
  const t = useTranslations("v1push");
  const tm = useTranslations("maintainer.push");
  const { locale } = useLocaleSwitch();
  const n = Object.fromEntries([
    ...PUSH_STRING_KEYS.map((k) => [k, { title: t(`n.${k}.title`), body: t.raw(`n.${k}.body`) as string }]),
    ...MAINTAINER_PUSH_KEYS.map((k) => [k, { title: tm(`${k}.title`), body: tm(`${k}.body`) }]),
  ]) as PushStrings["n"];
  return { locale, dir: dirOf(locale), n };
}

/**
 * "Notify me" for this device (customer /security and the desk home). Asks
 * for permission only on the click. Unsupported, denied, unreachable: a
 * quiet line of text, and the app works exactly the same.
 */
export function PushToggle({ variant = "customer", onState }: { variant?: "customer" | "desk" | "maintainer"; onState?: (s: PushState) => void }) {
  const t = useTranslations("v1push");
  const tm = useTranslations("maintainer.push");
  const { address } = useAccount();
  const session = useRampSession();
  const strings = usePushStrings();
  const [state, setState] = useState<PushState | "loading">("loading");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void pushState().then((s) => live && setState(s));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (state !== "loading") onState?.(state);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  // Keep the service worker's strings in the current locale.
  useEffect(() => {
    if (state === "on") void syncPushStrings(strings);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, strings.locale]);

  async function toggle() {
    setBusy(true);
    setFailed(false);
    try {
      if (state === "on") setState(await disablePush(session.ensure));
      else {
        const next = await enablePush(session.ensure, strings);
        setState(next);
        if (next === "off" || next === "unavailable") setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const on = state === "on";
  const shown = state === "on" || state === "off";

  return (
    <section className={`flex flex-col gap-md rounded-lg bg-surface shadow-card ${variant === "customer" ? "p-xl" : "p-lg"}`} data-testid="push-toggle">
      <h2 className="text-base font-semibold text-foreground">{t("title")}</h2>
      <p className="text-sm text-muted">{variant === "maintainer" ? tm("about") : variant === "desk" ? t("deskBody") : t("body")}</p>

      {variant === "maintainer" && state === "off" ? <p className="text-sm font-medium text-foreground" data-testid="push-replaces">{tm("replaces")}</p> : null}

      {shown && (
        <label className="flex items-center justify-between gap-md rounded-md bg-surface-alt px-lg py-md">
          <span className="text-sm font-medium text-foreground">{t("toggle")}</span>
          <button
            type="button"
            role="switch"
            aria-checked={on}
            disabled={busy || !address}
            onClick={toggle}
            className={`relative h-7 min-h-0 w-12 shrink-0 rounded-pill transition-colors disabled:opacity-60 ${on ? "bg-primary" : "bg-muted/60"}`}
          >
            <span className={`absolute top-1 h-5 w-5 rounded-pill bg-white shadow-card transition-all ${on ? "end-1" : "start-1"}`} />
          </button>
        </label>
      )}
      {busy && <p className="text-sm text-muted">{t("busy")}</p>}
      {on && !busy && <p className="text-sm text-success">{t("on")}</p>}
      {state === "unsupported" && <p className="text-sm text-muted">{t("unsupported")}</p>}
      {state === "denied" && <p className="text-sm text-muted">{t("denied")}</p>}
      {state === "unavailable" && !failed && <p className="text-sm text-muted">{t("unavailable")}</p>}
      {failed && !busy && <p className="text-sm text-danger">{t("failed")}</p>}

      {state !== "loading" && (
        <p className="border-t border-border pt-md text-xs text-muted">
          {t("privacy")} {t("bestEffort")}
        </p>
      )}
    </section>
  );
}
