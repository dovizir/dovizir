/**
 * Did the person close the fingerprint or wallet prompt themselves? Only that
 * stops "Not received" from being sent another way, so it must not match a
 * sponsor or bundler that refused the step ("rejected", "not allowed" …).
 */
const NAMES = new Set(["UserRejectedRequestError", "NotAllowedError", "AbortError"]);
const WORDS = /user (rejected|denied|cancell?ed)|timed out or was not allowed/i;

export function isCancelled(e: unknown): boolean {
  let x = e as { name?: string; code?: unknown; message?: string; details?: string; cause?: unknown } | null | undefined;
  for (let i = 0; x && typeof x === "object" && i < 8; i++) {
    if ((x.name && NAMES.has(x.name)) || x.code === 4001 || WORDS.test(`${x.details ?? ""} ${x.message ?? ""}`)) return true;
    x = x.cause as typeof x;
  }
  return false;
}
