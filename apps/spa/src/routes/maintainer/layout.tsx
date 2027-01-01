import { Outlet } from "react-router-dom";
import { useTranslations } from "next-intl";
import { ConnectButton } from "@/components/connect-button";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { MaintainerNav } from "@/components/maintainer/nav";
import { useMaintainerInstall } from "@/lib/maintainer/install";

/** The maintainer app's shell: one column, four tabs at the bottom. */
export default function MaintainerLayout() {
  const t = useTranslations("maintainer");
  useMaintainerInstall(t("title"));
  return (
    <div className="min-h-dvh pb-[calc(6rem+env(safe-area-inset-bottom))]">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-[40rem] flex-wrap items-center justify-between gap-sm px-lg py-md">
          <h1 className="flex min-w-0 items-center gap-xs font-heading text-base font-semibold text-foreground">
            <img src="/logo.svg" alt="" width="24" height="24" className="block shrink-0" />
            {t("title")}
          </h1>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-sm">
            <LocaleSwitcher />
            <ConnectButton onboarding={false} showAddress />
          </div>
        </div>
      </header>
      <main className="mx-auto flex max-w-[40rem] flex-col gap-lg px-lg py-lg">
        <Outlet />
      </main>
      <MaintainerNav />
    </div>
  );
}
