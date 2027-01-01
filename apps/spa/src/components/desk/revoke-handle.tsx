import { useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { Card, Msg, btn2Cls, inputCls } from "@/components/v1d-ui";
import { useAccountInput } from "@/lib/v1d/use-account-input";
import { useHandleAction } from "@/lib/directory";

/** The desk takes a member's @handle away (impersonation). It is retired for good. */
export function RevokeHandle() {
  const t = useTranslations("v1d");
  const act = useHandleAction();
  const qc = useQueryClient();
  const [raw, setRaw] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const target = useAccountInput(raw);
  const handle = target.state === "found" ? target.handle : undefined;

  async function revoke() {
    if (!handle || !target.address) return;
    if (!window.confirm(t("revokeConfirm", { handle }))) return;
    setState("busy");
    try {
      await act("revoke", handle, target.address);
      await qc.invalidateQueries({ queryKey: ["directory-resolve"] });
      setRaw("");
      setState("done");
    } catch {
      setState("error");
    }
  }

  return (
    <Card title={t("revokeTitle")} hint={t("revokeHint")}>
      <div className="flex flex-wrap gap-sm" data-testid="revoke-handle">
        <input
          dir="ltr"
          className={`${inputCls} min-w-0 flex-1`}
          placeholder="@handle"
          aria-label={t("revokeTitle")}
          value={raw}
          onChange={(e) => {
            setRaw(e.target.value);
            setState("idle");
          }}
        />
        <button type="button" className={btn2Cls} disabled={!handle || state === "busy"} onClick={revoke}>
          {t("revokeButton")}
        </button>
      </div>
      {target.state === "notYours" && <Msg tone="danger">{t("notYourMember")}</Msg>}
      {state === "done" && <Msg tone="success">{t("revoked")}</Msg>}
      {state === "error" && <Msg tone="danger">{t("revokeFailed")}</Msg>}
    </Card>
  );
}
