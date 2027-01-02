import { useState } from "react";
import { useTranslations } from "next-intl";
import { isValidHandle } from "@dovizir/sdk";
import { Card, Msg, btn2Cls, inputCls } from "@/components/v1d-ui";
import { DirectoryError, useHandleAction, useHandleOwner } from "@/lib/directory";

/** The maintainer takes any @handle away (impersonation). It is retired for good. */
export function HandleAdmin() {
  const t = useTranslations("v1d");
  const tg = useTranslations("v1g2");
  const te = useTranslations("toman.err");
  const ownerOf = useHandleOwner();
  const act = useHandleAction();
  const [raw, setRaw] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "none" | "error">("idle");
  const handle = raw.trim().replace(/^@/, "").toLowerCase();

  async function revoke() {
    setState("busy");
    try {
      const account = await ownerOf(handle);
      if (!window.confirm(t("revokeConfirm", { handle }))) return setState("idle");
      await act("revoke", handle, account);
      setRaw("");
      setState("done");
    } catch (e) {
      setState(e instanceof DirectoryError && e.problem === "notFound" ? "none" : "error");
    }
  }

  return (
    <Card title={t("revokeTitle")} hint={t("revokeHint")}>
      <div className="flex flex-wrap gap-sm" data-testid="admin-handle">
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
        <button type="button" className={btn2Cls} disabled={!isValidHandle(handle) || state === "busy"} onClick={revoke}>
          {t("revokeButton")}
        </button>
      </div>
      {state === "done" && <Msg tone="success">{t("revoked")}</Msg>}
      {state === "none" && <Msg>{tg("handleNotFound")}</Msg>}
      {state === "error" && <Msg tone="danger">{te("generic")}</Msg>}
    </Card>
  );
}
