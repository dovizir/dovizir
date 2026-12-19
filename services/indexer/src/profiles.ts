import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Sarraf public profiles — name + logo, rendered inside the consumer app
 * (balance card, sign-up sponsor screen).
 *
 * The store is a maintainer-owned JSON file, written through the
 * maintainer-signed POST /admin/sarraf-profile (older hand-edited files keep
 * working). Three rules carry the security weight
 * (design: sarraf-onboarding.md §2):
 *
 *  - branding is served ONLY for certified sarrafs — certification is
 *    permissionless, so file-listing alone must never brand our surfaces;
 *  - branding is served only while the maintainer has the sarraf LISTED
 *    (`listed: false` withdraws it without losing the record);
 *  - everything fails CLOSED: bad file, bad entry, bad field → no branding.
 */

export interface SarrafProfile {
  name: string;
  logo?: string;
}

/** What the file holds per sarraf: the served profile plus admin state. */
export interface StoredProfile extends SarrafProfile {
  /** Missing = listed (hand-edited files predate the flag). */
  listed: boolean;
  /** issuedAt of the last signed update; later updates must be newer. */
  issuedAt: number;
}

export type ProfileMap = Record<string, SarrafProfile>;
export type StoredProfileMap = Record<string, StoredProfile>;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export function loadProfileStore(path: string): StoredProfileMap {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};

  const out: StoredProfileMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ADDRESS_RE.test(key)) continue;
    if (typeof value !== "object" || value === null) continue;
    const { name, logo, listed, issuedAt } = value as Record<string, unknown>;
    if (typeof name !== "string" || name.trim() === "") continue;
    const profile: StoredProfile = {
      name,
      listed: listed !== false,
      issuedAt: typeof issuedAt === "number" && Number.isFinite(issuedAt) ? issuedAt : 0,
    };
    if (typeof logo === "string" && logo.trim() !== "") profile.logo = logo;
    out[key.toLowerCase()] = profile;
  }
  return out;
}

/** The served map: listed entries only, name + logo only. */
export function loadProfiles(path: string): ProfileMap {
  const out: ProfileMap = {};
  for (const [k, p] of Object.entries(loadProfileStore(path))) {
    if (!p.listed) continue;
    out[k] = p.logo ? { name: p.name, logo: p.logo } : { name: p.name };
  }
  return out;
}

/** The certified gate: a profile exists AND the chain says certified. */
export function profileFor(
  profiles: ProfileMap,
  sarraf: string,
  certified: boolean,
): SarrafProfile | null {
  if (!certified) return null;
  return profiles[sarraf.toLowerCase()] ?? null;
}

/** Atomic write (tmp + rename) of one entry; the rest of the file is kept. */
export function writeProfile(path: string, sarraf: string, entry: StoredProfile): void {
  const all = loadProfileStore(path);
  all[sarraf.toLowerCase()] = entry;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n");
  renameSync(tmp, path);
}

// ------------------------------------------------------------------ logos

/** Uploaded logos live next to the profiles file. */
export const logoDir = (profilesPath: string) => join(dirname(profilesPath), "sarraf-logos");
export const LOGO_MAX_BYTES = 256 * 1024;
export const LOGO_FILE_RE = /^[0-9a-f]{64}\.(png|jpg|webp)$/;

const LOGO_TYPES: Record<string, { ext: "png" | "jpg" | "webp"; magic: (b: Buffer) => boolean }> = {
  "image/png": { ext: "png", magic: (b) => b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) },
  "image/jpeg": { ext: "jpg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/webp": {
    ext: "webp",
    magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
  },
};
export const LOGO_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/**
 * Validate an uploaded logo: raster only (no SVG — it can carry script),
 * size-capped, and the bytes must really be the declared type.
 */
export function checkLogo(mime: string, bytes: Buffer): { ok: true; sha256: string; ext: string } | { ok: false; error: string } {
  const t = LOGO_TYPES[mime.toLowerCase()];
  if (!t) return { ok: false, error: "logo must be png, jpeg or webp" };
  if (bytes.length === 0 || bytes.length > LOGO_MAX_BYTES) return { ok: false, error: "logo must be 1 byte..256 KiB" };
  if (!t.magic(bytes)) return { ok: false, error: "logo bytes do not match its type" };
  return { ok: true, sha256: createHash("sha256").update(bytes).digest("hex"), ext: t.ext };
}

export function storeLogo(profilesPath: string, sha256: string, ext: string, bytes: Buffer): string {
  const dir = logoDir(profilesPath);
  mkdirSync(dir, { recursive: true });
  const file = `${sha256}.${ext}`;
  writeFileSync(join(dir, file), bytes);
  return `/sarraf-logos/${file}`;
}
