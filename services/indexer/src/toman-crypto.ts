/**
 * Encryption at rest for the toman records' personal data: checked names (and
 * the sarraf's signature over them, which would otherwise let anyone holding
 * the database test name guesses) and the one card a deal shares.
 *
 * AES-256-GCM. The key comes from the server environment (TOMAN_DATA_KEY: 32
 * bytes as 64 hex characters or base64), never from the database. Missing or
 * malformed key = no key: every caller fails CLOSED (nothing is stored,
 * nothing is released). Each blob is bound to its row through the AAD
 * ("name|<member>", "card|<deal>"), so a ciphertext copied to another row
 * does not open. Plaintext and key never reach a log line or an error message.
 *
 * Blob format: "v1." + base64(iv[12] | tag[16] | ciphertext).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type DataKey = { readonly bytes: Buffer };

/** The key from TOMAN_DATA_KEY (or the variable named), or null (absent / not exactly 32 bytes). */
export function loadDataKey(env: Record<string, string | undefined>, name = "TOMAN_DATA_KEY"): DataKey | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  let bytes: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) bytes = Buffer.from(raw, "hex");
  else if (/^[A-Za-z0-9+/]{43}=?$/.test(raw)) bytes = Buffer.from(raw, "base64");
  if (!bytes || bytes.length !== 32) return null;
  // Not printable: a stray console.log(key) shows nothing useful.
  const key = { bytes };
  Object.defineProperty(key, "toJSON", { value: () => "<toman data key>", enumerable: false });
  Object.defineProperty(key, Symbol.for("nodejs.util.inspect.custom"), { value: () => "<toman data key>", enumerable: false });
  return key;
}

export class NoDataKey extends Error {
  constructor() {
    super("toman data key not configured");
  }
}

export function seal(key: DataKey | null, plaintext: string, aad: string): string {
  if (!key) throw new NoDataKey();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key.bytes, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")}`;
}

/** The plaintext, or null if the blob does not open with this key and AAD (never the reason). */
export function open(key: DataKey | null, blob: string, aad: string): string | null {
  if (!key) throw new NoDataKey();
  if (!blob.startsWith("v1.")) return null;
  try {
    const raw = Buffer.from(blob.slice(3), "base64");
    if (raw.length < 28) return null;
    const d = createDecipheriv("aes-256-gcm", key.bytes, raw.subarray(0, 12));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}
