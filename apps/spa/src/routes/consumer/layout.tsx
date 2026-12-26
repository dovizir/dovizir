import { lazy, Suspense } from "react";
import { Outlet } from "react-router-dom";
import { isCourierEnabled } from "@dovizir/sdk";
import { useTranslations } from "next-intl";
import { BottomNav } from "@/components/bottom-nav";
import { ConnectButton } from "@/components/connect-button";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { PersonaSwitcher } from "@/components/persona-switcher";
import { JoinCapture } from "@/components/join-capture";
import { HelpIndexLink } from "@/components/help/help-link";
import { WordsBanner } from "@/components/recovery/words";
import { MemberTankNotice } from "@/components/tank/notice";

// v1.1: loaded only when the flag is on, so a v1 bundle carries no courier code.
const CourierBackground = isCourierEnabled() ? lazy(() => import("@/components/v11-courier-background")) : null;

/** Consumer shell: wordmark header, content column, bottom navigation. */
export default function ConsumerLayout() {
  const t = useTranslations("common");

  return (
    <div className="min-h-dvh pb-2xl">
      <JoinCapture />
      {CourierBackground && (
        <Suspense fallback={null}>
          <CourierBackground />
        </Suspense>
      )}
      <header className="sticky top-0 z-10 border-b border-border bg-background/90 backdrop-blur">
        <div className="mx-auto flex max-w-[28rem] flex-wrap items-center justify-between gap-md px-lg py-md">
          <span className="flex items-center gap-xs font-heading text-base font-extrabold text-primary">
            <img src="/logo.svg" alt="" width="24" height="24" className="block" />
            {/* Below 380px the logo alone keeps the header on ONE row (help,
                language and wallet controls need the width). */}
            <span className="max-[379px]:sr-only">{t("appName")}</span>
          </span>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-xs">
            <PersonaSwitcher />
            <HelpIndexLink />
            <LocaleSwitcher />
            <ConnectButton />
          </div>
        </div>
      </header>
      <main className="mx-auto flex max-w-[28rem] flex-col gap-lg px-lg py-xl pb-[96px]">
        <WordsBanner href="/recovery" />
        <MemberTankNotice />
        <div><Outlet /></div>
      </main>
      <BottomNav />
    </div>
  );
}
