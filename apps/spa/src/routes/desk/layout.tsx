import { Outlet } from "react-router-dom";
import { useTranslations } from "next-intl";
import { ConnectButton } from "@/components/connect-button";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { PersonaSwitcher } from "@/components/persona-switcher";
import { DeskNav } from "@/components/desk/desk-nav";
import { DeskTankNotice } from "@/components/tank/notice";
import { V1cRecoveryBanner } from "@/components/v1c-recovery-banner";
import { EarlierSend } from "@/components/earlier-send";
import { WordsBanner, WordsStep } from "@/components/recovery/words";

/** Sarraf desk shell: desktop-first dashboard chrome with a side rail. */
export default function DeskLayout() {
  const t = useTranslations("desk");
  const tCommon = useTranslations("common");

  return (
    <div className="flex min-h-dvh">
      <aside className="hidden w-64 shrink-0 border-e border-border bg-surface p-xl md:block">
        <span className="flex items-center gap-xs font-heading text-base font-extrabold text-primary">
          <img src="/logo.svg" alt="" width="24" height="24" className="block" />
          {tCommon("appName")}
        </span>
        <p className="mt-sm text-sm text-muted">{t("subtitle")}</p>
        <DeskNav />
      </aside>
      <div className="min-w-0 flex-1">
        <header className="border-b border-border">
          <div className="flex flex-wrap items-center justify-between gap-md px-lg py-md md:px-xl md:py-lg">
            <h1 className="whitespace-nowrap font-heading text-lg font-semibold text-foreground md:text-xl">
              {t("title")}
            </h1>
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-sm">
              <PersonaSwitcher />
              <LocaleSwitcher />
              <ConnectButton showAddress />
            </div>
          </div>
          {/* Phones: the side rail is hidden, so the sections scroll in a strip. */}
          <DeskNav variant="strip" />
        </header>
        <main className="flex flex-col gap-lg px-lg py-xl md:px-xl">
          {/* A recovery pending on the DESK's own account, on every desk screen. */}
          <V1cRecoveryBanner />
          <EarlierSend />
          <WordsBanner href="/desk/account-recovery" />
          <DeskTankNotice />
          <WordsStep audience="desk" />
          <div><Outlet /></div>
        </main>
      </div>
    </div>
  );
}
