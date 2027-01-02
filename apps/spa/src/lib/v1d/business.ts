/**
 * The details a sarraf gives about its business (components/desk/business-card.tsx):
 * what was typed, and what the server answered. Pure, so it is unit-tested.
 */
import { NO_BUSINESS_DETAILS, normalizeBusinessDetails, type BusinessDetails, type BusinessField, type BusinessProblem } from "@dovizir/sdk";
import { toAsciiDigits } from "@/lib/ascii-digits";

/** Every field as it stands in its input. */
export type TypedBusiness = Record<BusinessField, string>;
export const BUSINESS_FIELDS = Object.keys(NO_BUSINESS_DETAILS) as BusinessField[];

// Iran and Afghanistan count years in the Solar calendar. Its year starts in
// March, so 621 is right for the nine months that the year mostly lies in, and
// a year typed, stored and shown again stays the same.
const SOLAR = ["fa", "fa-AF", "ps"];
const SOLAR_OFFSET = 621;

/** A Gregorian year in the calendar of this language. */
export const yearFor = (year: number, locale: string): string => String(SOLAR.includes(locale) ? year - SOLAR_OFFSET : year);

/** What was typed as a year → Gregorian; 0 when it is no year. Where years are Solar, both calendars are understood. */
export function yearFrom(typed: string, locale: string): number {
  const s = toAsciiDigits(typed).trim();
  if (!/^\d{4}$/.test(s)) return 0;
  const y = Number(s);
  return SOLAR.includes(locale) && y >= 1300 && y < 1500 ? y + SOLAR_OFFSET : y;
}

export const typedFrom = (d: BusinessDetails | null, locale: string): TypedBusiness => {
  const given = d ?? NO_BUSINESS_DETAILS;
  return { ...given, since: given.since ? yearFor(given.since, locale) : "" };
};

/** The one spelling the server takes, and the fields that need another look. */
export const readBusiness = (t: TypedBusiness, locale: string, thisYear = new Date().getUTCFullYear()): { details: BusinessDetails; bad: BusinessProblem[] } =>
  normalizeBusinessDetails({ ...t, since: yearFrom(t.since, locale) }, thisYear);

/** The server said no. */
export class BusinessError extends Error {
  constructor(
    readonly status: number,
    readonly error = "",
    readonly fields: BusinessProblem[] = [],
  ) {
    super(`business details ${status}`);
  }
}

/** Why nothing was stored, as a message key of `business.sendFailed`. */
export function sendProblem(e: unknown): "clock" | "often" | "unavailable" | "other" {
  if (!(e instanceof BusinessError)) return "other"; // no network, or the signature was declined
  if (e.status === 401 && e.error === "stale signature") return "clock";
  if (e.status === 429) return "often";
  return e.status === 503 ? "unavailable" : "other";
}
