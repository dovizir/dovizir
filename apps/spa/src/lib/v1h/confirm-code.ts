import { keccak256, concatHex } from "viem";
import { toAsciiDigits } from "../ascii-digits";

/**
 * Four digits derived from a device key. The NEW device shows them; the person
 * adding it types them, so the warning cannot be tapped through and they are
 * made to look at the other device. Not a secret and not authentication.
 */
export function deviceCode(k: { x: `0x${string}`; y: `0x${string}` }): string {
  return (BigInt(keccak256(concatHex([k.x, k.y]))) % 10_000n).toString().padStart(4, "0");
}

/** Persian / Arabic-Indic digits, spaces and bidi marks count the same as ASCII. */
export function codeMatches(typed: string, code: string): boolean {
  return toAsciiDigits(typed).replace(/[\s‎‏⁦-⁩]/g, "") === code;
}

/**
 * Twelve digits of the same hash, for the Dovizir reviewer to compare with what
 * the person reads out. The key in the queue comes from our server, so this one
 * must be too long to grind: four digits could be matched in seconds.
 */
export function reviewCode(k: { x: `0x${string}`; y: `0x${string}` }): string {
  const n = (BigInt(keccak256(concatHex([k.x, k.y]))) % 1_000_000_000_000n).toString().padStart(12, "0");
  return `${n.slice(0, 4)} ${n.slice(4, 8)} ${n.slice(8)}`;
}
