import { useState } from "react";
import { useTranslations } from "next-intl";
import { useAccount } from "wagmi";
import { sarrafSlug } from "@dovizir/sdk";
import { QrCode } from "@/components/notes/qr-code";
import { Card, Msg, btnCls, btn2Cls } from "@/components/v1d-ui";
import { HelpLink } from "@/components/help/help-link";
import { useSarrafState } from "@/components/v1d-ledger";
import { markInviteShared } from "@/lib/v1help/checklist";

/** The link a customer opens to join this desk (welcome binds ?sarraf=<slug>). */
export function inviteLink(address: string): string {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}/welcome?sarraf=${sarrafSlug(address)}`;
}

/** Desk invite: link + QR, with copy / native share. Sharing ticks the checklist. */
export function InviteCard() {
  const t = useTranslations("v1help.invite");
  const { address } = useAccount();
  const s = useSarrafState().data;
  const [copied, setCopied] = useState(false);
  if (!address) return null;
  const link = inviteLink(address);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard refused: the link is still selectable below */
    }
    markInviteShared(address!);
  }
  async function share() {
    try {
      await navigator.share({ title: t("shareText"), text: t("shareText"), url: link });
      markInviteShared(address!);
    } catch {
      /* cancelled */
    }
  }

  return (
    <Card title={t("title")} hint={t("hint")} help={<HelpLink audience="desk" article="invite" />}>
      <div id="invite" className="flex flex-col items-center gap-md text-center" data-testid="desk-invite">
        <QrCode value={link} size={192} />
        <p className="break-all font-mono text-xs text-muted" dir="ltr">
          {link}
        </p>
        <div className="flex flex-wrap justify-center gap-sm">
          <button type="button" className={btnCls} onClick={copy}>
            {copied ? t("copied") : t("copy")}
          </button>
          {canShare ? (
            <button type="button" className={btn2Cls} onClick={share}>
              {t("share")}
            </button>
          ) : null}
        </div>
        {s && !s.live && !s.suspended ? <Msg>{t("notCertified")}</Msg> : null}
      </div>
    </Card>
  );
}
