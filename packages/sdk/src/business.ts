/**
 * What a sarraf tells about its business, for the check that certification
 * needs. Private: only the sarraf, the maintainer, the business approver and
 * the evidence collector read it from the indexer.
 *
 * The sarraf signs every field in clear, in its own domain and primaryType, so
 * no other signature can store or delete details. `normalizeBusinessDetails`
 * is the ONE spelling: the app shows and signs it, the indexer refuses anything
 * else, so what is stored is exactly what was signed.
 */
import type { Address } from "viem";
import { deploymentDomain } from "./domain";
import { normalizePhone } from "./recovery";

export const BUSINESS_DOMAIN_NAME = "Dovizir Business Details";
export const BUSINESS_DOMAIN_VERSION = "1";
/** How old a signature may be. */
export const BUSINESS_TTL_SECONDS = 600;

export interface BusinessDetails {
  name: string;
  /** The street address. */
  address: string;
  /** "+" and digits. */
  phone: string;
  /** The year it started, Gregorian. */
  since: number;
  /** A public https address without a query, or "". */
  website: string;
  /** A public channel's name without "@", or "". */
  telegram: string;
  /** A user name without "@", or "". */
  instagram: string;
}
export type BusinessField = keyof BusinessDetails;

export const NO_BUSINESS_DETAILS: BusinessDetails = { name: "", address: "", phone: "", since: 0, website: "", telegram: "", instagram: "" };

/** Longest accepted, in characters. */
export const BUSINESS_MAX = { name: 80, address: 300, website: 200, request: 300 } as const;

// ------------------------------------------------------------------ spelling

/** Characters nobody sees, which can make one text look like another. Persian's half-space (U+200C) stays. */
const HIDDEN = /(?![\t-\r])[\p{Cc}\p{Cs}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
export const plainLine = (s: string): string => s.replace(HIDDEN, "").replace(/\s+/gu, " ").trim().normalize("NFC");

/** Names that never belong to a public website. */
const NOT_PUBLIC = /(^|\.)(localhost|localdomain|local|internal|intranet|private|corp|lan|home|arpa|onion|test|example|invalid)$/;

/** A public https address (no port, user, query or fragment), or null. Whether it answers, and from where, the collector sees. */
export function publicHttpsUrl(raw: string): string | null {
  const s = plainLine(raw);
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  // The parser has already turned every way of writing an IPv4 address into digits and dots.
  if (!/^([a-z0-9_-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(u.hostname) || NOT_PUBLIC.test(u.hostname)) return null;
  u.search = "";
  u.hash = "";
  return u.href.length <= BUSINESS_MAX.website ? u.href : null;
}

/** "@name", "name" or a link to it. A private channel's invitation and a link to one post are not names. */
const nameOrLink = (raw: string, link: RegExp, name: RegExp): string | null => {
  const s = plainLine(raw);
  const n = link.exec(s)?.[1] ?? s.replace(/^@/, "");
  return name.test(n) ? n : null;
};
export const telegramName = (raw: string) =>
  nameOrLink(raw, /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?@?([^/?#]+)\/?(?:[?#].*)?$/i, /^[a-z]\w{3,31}$/i);
export const instagramName = (raw: string) =>
  nameOrLink(raw, /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/@?([^/?#]+)\/?(?:[?#].*)?$/i, /^[a-z0-9._]{1,30}$/i);

/** "page": none of website, Telegram and Instagram was given, and one is needed. */
export type BusinessProblem = BusinessField | "page";

/** What was typed → the one spelling, and the fields that cannot be used (those come back as typed). */
export function normalizeBusinessDetails(raw: BusinessDetails, thisYear: number): { details: BusinessDetails; bad: BusinessProblem[] } {
  const details = { ...raw };
  const bad: BusinessProblem[] = [];
  const text = (k: "name" | "address", min: number) => {
    const s = plainLine(raw[k]);
    if (s.length < min || s.length > BUSINESS_MAX[k]) bad.push(k);
    else details[k] = s;
  };
  const optional = (k: "website" | "telegram" | "instagram", read: (s: string) => string | null) => {
    if (!plainLine(raw[k])) return void (details[k] = "");
    const s = read(raw[k]);
    if (s === null) bad.push(k);
    else details[k] = s;
  };
  text("name", 2);
  text("address", 10);
  const phone = normalizePhone(raw.phone);
  if (phone) details.phone = phone;
  else bad.push("phone");
  if (!Number.isInteger(raw.since) || raw.since < 1900 || raw.since > thisYear) bad.push("since");
  optional("website", publicHttpsUrl);
  optional("telegram", telegramName);
  optional("instagram", instagramName);
  if (!details.website && !details.telegram && !details.instagram) bad.push("page");
  return { details, bad };
}

// ------------------------------------------------------------------ messages

export interface BusinessDetailsUpdate extends BusinessDetails {
  sarraf: Address;
  /** "delete" carries NO_BUSINESS_DETAILS. */
  action: "set" | "delete";
  issuedAt: bigint; // unix seconds; must be fresh and strictly increase per sarraf
}

export function buildBusinessDetailsTypedData(u: BusinessDetailsUpdate, chainId: number, guard: Address) {
  return {
    domain: deploymentDomain(BUSINESS_DOMAIN_NAME, BUSINESS_DOMAIN_VERSION, chainId, guard),
    types: {
      BusinessDetails: [
        { name: "sarraf", type: "address" },
        { name: "action", type: "string" },
        { name: "name", type: "string" },
        { name: "address", type: "string" },
        { name: "phone", type: "string" },
        { name: "since", type: "uint16" },
        { name: "website", type: "string" },
        { name: "telegram", type: "string" },
        { name: "instagram", type: "string" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "BusinessDetails" as const,
    message: u,
  };
}

/** Whoever decides about businesses (the approver; the maintainer while nobody is named) tells the sarraf what has to change first. */
export interface BusinessChangeRequest {
  reviewer: Address;
  sarraf: Address;
  /** The version of the details it is about: a later one clears it. */
  version: number;
  /** "" takes the request back. */
  text: string;
  issuedAt: bigint; // unix seconds; must be fresh and strictly increase per sarraf
}

export function buildBusinessChangeRequestTypedData(r: BusinessChangeRequest, chainId: number, guard: Address) {
  return {
    domain: deploymentDomain(BUSINESS_DOMAIN_NAME, BUSINESS_DOMAIN_VERSION, chainId, guard),
    types: {
      BusinessChangeRequest: [
        { name: "reviewer", type: "address" },
        { name: "sarraf", type: "address" },
        { name: "version", type: "uint32" },
        { name: "text", type: "string" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "BusinessChangeRequest" as const,
    message: r,
  };
}

// ------------------------------------------------------------------- replies

/**
 * Whatever happened last: nothing (or deleted), sent, approved, or asked to
 * change (an approval withdrawn counts as that). An approval counts for the
 * version the approver had on the screen; a later one stays "checking".
 * "waiting": sent, and the check starts once the sarraf has 1 USDT in the pool.
 */
export type BusinessState = "none" | "waiting" | "checking" | "approved" | "change";

/** GET /business-details/:sarraf (read session of that sarraf, the maintainer or the approver); the POSTs answer the same. */
export interface BusinessDetailsReply {
  /** As they stand now; null: never given, or deleted. */
  details: BusinessDetails | null;
  /** The last change, a deletion included. 0 / null: never given. */
  version: number;
  changedAt: number | null;
  state: BusinessState;
  /** With state "change": what has to change, in the words of whoever checked. Text only. */
  request: string | null;
  /** The approval in force on the chain, whatever happened since. */
  approvedAt: number | null;
  /** What the sarraf writes on its own page, to show that the page is its own. */
  mark: string;
  /** Only to the maintainer and the approver: every version, oldest first. */
  history?: { version: number; at: number; deleted: boolean; details: BusinessDetails | null }[];
}

/** The same address with the evidence collector's token, while a check of this sarraf is open. */
export type BusinessForCollector = Pick<BusinessDetailsReply, "details" | "mark">;
