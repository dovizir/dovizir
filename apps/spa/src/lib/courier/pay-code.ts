/**
 * The payee's offline code: what a payer with no network scans to know whom to
 * sign a note to. It carries the account itself (a @handle needs the server),
 * encoded so that no screen, link or clipboard ever reads as an address; both
 * phones then compare the check code computed from it.
 */
import { bytesToHex, getAddress, hexToBytes, type Address } from "viem";

const PREFIX = "dvzp1:";

export function courierPayCode(account: Address): string {
  const b64 = btoa(String.fromCharCode(...hexToBytes(account)));
  return PREFIX + b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function parseCourierPayCode(text: string): Address | null {
  const m = /^dvzp1:([A-Za-z0-9_-]{27})$/.exec(text.trim());
  if (!m) return null;
  const raw = atob(m[1].replace(/-/g, "+").replace(/_/g, "/"));
  return getAddress(bytesToHex(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
}
