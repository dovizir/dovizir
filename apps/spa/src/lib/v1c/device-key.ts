import { createWebAuthnCredential } from "viem/account-abstraction";

const PENDING = "dovizir.v1c.pending-key";

/** x,y (32 bytes each, 0x-hex) from a WebAuthn public key hex (64 bytes, or 65 with the 0x04 prefix). */
export function splitPublicKey(publicKey: string): { x: `0x${string}`; y: `0x${string}` } {
  const h = publicKey.replace(/^0x/, "");
  const xy = h.slice(-128);
  return { x: `0x${xy.slice(0, 64)}`, y: `0x${xy.slice(64)}` };
}

export const encodeDeviceKey = (k: { x: string; y: string }) => `dvzkey:${k.x.replace(/^0x/, "")}:${k.y.replace(/^0x/, "")}`;

/** Accepts dvzkey:x:y, "x y", "x,y", or one 128-hex blob. Returns null if not a P-256 point shape. */
export function parseDeviceKey(raw: string): { x: `0x${string}`; y: `0x${string}` } | null {
  const hexes = raw.match(/[0-9a-fA-F]{64,130}/g) ?? [];
  const clean = hexes.map((h) => h.replace(/^0x/, ""));
  if (clean.length === 2 && clean.every((h) => h.length === 64)) return { x: `0x${clean[0]}`, y: `0x${clean[1]}` };
  if (clean.length === 1 && (clean[0].length === 128 || clean[0].length === 130)) return splitPublicKey(clean[0]);
  return null;
}

/** Creates a passkey WITHOUT activating it as this device's account. */
export async function createPendingDeviceKey() {
  // Random user id, as in createCredential: a shared one overwrites the passkey already on this keychain.
  const cred = await createWebAuthnCredential({ user: { id: crypto.getRandomValues(new Uint8Array(32)), name: "Dovizir (new phone)" } });
  window.localStorage.setItem(PENDING, JSON.stringify({ id: cred.id, publicKey: cred.publicKey }));
  return splitPublicKey(cred.publicKey);
}

export function peekPendingDeviceKey() {
  try {
    const raw = window.localStorage.getItem(PENDING);
    return raw ? splitPublicKey((JSON.parse(raw) as { publicKey: string }).publicKey) : null;
  } catch {
    return null;
  }
}
