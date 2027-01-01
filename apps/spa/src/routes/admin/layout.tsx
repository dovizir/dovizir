import { Link, Outlet } from "react-router-dom";
import { useTranslations } from "next-intl";
import { ConnectButton } from "@/components/connect-button";
import { LocaleSwitcher } from "@/components/locale-switcher";

/** Maintainer console shell: single column, no side rail. */
export default function AdminLayout() {
  const t = useTranslations("v1d");
  const tm = useTranslations("maintainer");
  return (
    <div className="min-h-dvh">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-md px-lg py-md md:px-xl md:py-lg">
          <h1 className="flex min-w-0 items-center gap-xs font-heading text-lg font-semibold text-foreground md:text-xl">
            <img src="/logo.svg" alt="" width="24" height="24" className="block shrink-0" />
            {t("adminTitle")}
          </h1>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-sm">
            <Link to="/maintainer" className="tap-link text-sm font-medium text-primary">{tm("open")}</Link>
            <LocaleSwitcher />
            <ConnectButton onboarding={false} showAddress />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-lg py-xl md:px-xl">
        <Outlet />
      </main>
    </div>
  );
}
