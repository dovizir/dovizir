/**
 * The member's own recovery choice (RecoveryModule.setRecoverer).
 *
 * The app opts a member in by itself: the first sponsored write after the desk
 * approves them batches setRecoverer(<the sarraf of their invite link>). The
 * member can also turn recovery OFF (setRecoverer(0), which since #79 also
 * cancels a pending request). That choice must stick: without a persisted
 * opt-out, the very next write (after a reload) saw recovererOf == 0, took it
 * for "not opted in yet" and silently re-armed recovery. The flag is per
 * account, on this device; the chain stays the source of truth for the state.
 */

const KEY = (account: string) => `dovizir.recovery.optedOut.${account.toLowerCase()}`;

function store(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function markRecoveryOptedOut(account: string): void {
  store()?.setItem(KEY(account), "1");
}
export function clearRecoveryOptedOut(account: string): void {
  store()?.removeItem(KEY(account));
}
export function isRecoveryOptedOut(account: string): boolean {
  return store()?.getItem(KEY(account)) === "1";
}

/**
 * Should the next write batch an automatic setRecoverer(chosen)?
 *   chosen   the sarraf of the invite link (null: none — never auto-choose, F4)
 *   sponsor  MemberRegistry.sarrafOf(account)
 *   current  RecoveryModule.recovererOf(account)
 *   optedOut the member turned recovery off on this device
 * "done": already set (cache it); "set": batch it; "skip": leave it alone.
 */
export function autoRecovererDecision(i: {
  chosen: string | null;
  sponsor: string;
  current: string;
  optedOut: boolean;
}): "done" | "set" | "skip" {
  if (!i.chosen) return "skip";
  const chosen = i.chosen.toLowerCase();
  if (i.current.toLowerCase() === chosen) return "done";
  // Turned off by the member: only the member turns it back on.
  if (i.optedOut) return "skip";
  if (i.sponsor.toLowerCase() !== chosen) return "skip";
  return "set";
}
