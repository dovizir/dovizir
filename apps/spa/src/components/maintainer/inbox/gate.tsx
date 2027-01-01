import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { useAccount, useConnect, useDisconnect } from "wagmi";
import { Msg, btnCls, btn2Cls } from "@/components/v1d-ui";
import { useOnline, useRoles } from "@/lib/maintainer/api";
import type { Roles } from "@/lib/maintainer/decisions";

/** The maintainer's key lives in a browser or hardware wallet, not in a passkey. */
function WalletButton({ primary }: { primary?: boolean }) {
  const t = useTranslations("maintainer.state");
  const { connectors, connect, isPending } = useConnect();
  const { disconnectAsync } = useDisconnect();
  const injected = connectors.find((c) => c.type === "injected");
  if (!injected) return null;
  return (
    <button
      type="button"
      data-testid="maintainer-wallet"
      className={`${primary ? btnCls : btn2Cls} min-h-[44px] self-start`}
      disabled={isPending}
      onClick={async () => {
        await disconnectAsync().catch(() => {});
        connect({ connector: injected });
      }}
    >
      {t("connect")}
    </button>
  );
}

/** A state that fills the page: what is the case, and what to do about it. */
export function State({ title, children, testid }: { title: string; children: ReactNode; testid: string }) {
  return (
    <section className="flex flex-col gap-md rounded-lg bg-surface p-lg shadow-card" data-testid={testid}>
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}

/** Lets the maintainer and the business approver through; everybody else gets an explanation. */
export function Gate({ children }: { children: (roles: Roles) => ReactNode }) {
  const t = useTranslations("maintainer.state");
  const { address } = useAccount();
  const roles = useRoles();
  const online = useOnline();
  if (!address)
    return (
      <State title={t("noWallet")} testid="maintainer-no-wallet">
        <p className="text-sm text-muted">{t("noWalletBody")}</p>
        <WalletButton primary />
      </State>
    );
  // Roles already read stay good while the network is away.
  if (!roles.data) {
    if (online && !roles.isError) return <Msg>{t("loading")}</Msg>;
    const why = online ? "noChain" : "offline";
    return (
      <State title={t(why)} testid={online ? "maintainer-no-chain" : "maintainer-offline"}>
        <p className="text-sm text-muted">{t(`${why}Body`)}</p>
        <button type="button" className={`${btn2Cls} min-h-[44px] self-start`} disabled={roles.isFetching} onClick={() => void roles.refetch()}>{t("retry")}</button>
      </State>
    );
  }
  if (!roles.data.maintainer && !roles.data.approver)
    return (
      <State title={t("wrong")} testid="maintainer-wrong-account">
        <p dir="ltr" className="break-all font-mono text-xs text-muted rtl:text-right">{address}</p>
        <p className="text-sm text-muted">{t("wrongBody")}</p>
        <WalletButton />
      </State>
    );
  return <>{children(roles.data)}</>;
}
