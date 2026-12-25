/** Owners of a Coinbase Smart Wallet (MultiOwnable): who can spend, and what may be removed. */
export type Owner = { index: number; bytes: `0x${string}` } & (
  | { kind: "passkey"; x: `0x${string}`; y: `0x${string}` }
  | { kind: "address"; address: `0x${string}` }
);

export function decodeOwner(index: number, bytes: `0x${string}`): Owner | null {
  const h = bytes.slice(2);
  if (h.length === 128) return { index, bytes, kind: "passkey", x: `0x${h.slice(0, 64)}`, y: `0x${h.slice(64)}` };
  if (h.length === 64) return { index, bytes, kind: "address", address: `0x${h.slice(24)}` };
  return null; // "0x": a removed slot
}

export const isSameKey = (o: Owner, k: { x: string; y: string } | null) =>
  o.kind === "passkey" && !!k && o.x.toLowerCase() === k.x.toLowerCase() && o.y.toLowerCase() === k.y.toLowerCase();

export type Removable = "ok" | "recovery" | "thisDevice" | "lastPasskey" | "unknownDevice";

/**
 * Never: the RecoveryModule (recovery would break), the key this device signs
 * with (it would lock itself out), or the last passkey. When this device's own
 * key cannot be told apart, no passkey is removable.
 */
export function removable(o: Owner, all: Owner[], thisKey: { x: string; y: string } | null, recoveryModule: string): Removable {
  if (o.kind === "address") return o.address.toLowerCase() === recoveryModule.toLowerCase() ? "recovery" : "ok";
  if (all.filter((a) => a.kind === "passkey").length <= 1) return "lastPasskey";
  if (!all.some((a) => isSameKey(a, thisKey))) return "unknownDevice";
  return isSameKey(o, thisKey) ? "thisDevice" : "ok";
}
