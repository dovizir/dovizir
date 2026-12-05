import { Outlet } from "react-router-dom";
import { useTranslations } from "next-intl";
import { ConnectButton } from "@/components/connect-button";
import { LocaleSwitcher } from "@/components/locale-switcher";

/** Maintainer console shell: single column, no side rail. */
export default function AdminLayout() {
  const t = useTranslations("v1d");
  return (
    <div className="min-h-dvh">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-md px-xl py-lg">
          <h1 className="flex items-center gap-xs font-heading text-xl font-semibold text-foreground">
            <img src="/logo.svg" alt="" width="24" height="24" />
            {t("adminTitle")}
          </h1>
          <div className="flex items-center gap-sm">
            <LocaleSwitcher />
            <ConnectButton />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-xl py-xl">
        <Outlet />
      </main>
    </div>
  );
}
