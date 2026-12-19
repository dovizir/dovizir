/**
 * A tranche id (uint256 — the issuing sarraf's address as a number) as the
 * whole-byte, 32-byte hex @dovizir/notes requires. Never `0x${n.toString(16)}`:
 * that is "0x0" for tranche 0 and odd-length for any leading-zero nibble.
 * @param {bigint} id
 * @returns {`0x${string}`}
 */
export function trancheHex(id) {
  if (typeof id !== "bigint" || id < 0n || id >= 1n << 256n) {
    throw new Error(`tranche id out of uint256 range: ${String(id)}`);
  }
  return /** @type {`0x${string}`} */ ("0x" + id.toString(16).padStart(64, "0"));
}
