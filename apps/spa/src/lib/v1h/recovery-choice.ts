/** The member's own answer to "may my sarraf recover this account?", per (account, sarraf). */
const key = (account: string, sarraf: string) => `dovizir.recovery.choice.${account.toLowerCase()}.${sarraf.toLowerCase()}`;

export function loadChoice(account: string, sarraf: string): "on" | "off" | null {
  try {
    const v = localStorage.getItem(key(account, sarraf));
    return v === "on" || v === "off" ? v : null;
  } catch {
    return null;
  }
}

export function saveChoice(account: string, sarraf: string, v: "on" | "off"): void {
  try {
    localStorage.setItem(key(account, sarraf), v);
  } catch {
    /* private mode: asked again next time */
  }
}
