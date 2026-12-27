/**
 * The donor page (/support) and its admin tab are off unless the build sets
 * NEXT_PUBLIC_FEATURE_DONOR_PLEDGES=1 (and the indexer FEATURE_DONOR_PLEDGES=1).
 * Leave off until the charity registration is real: the page says it is.
 */
export const DONOR_PLEDGES = process.env.NEXT_PUBLIC_FEATURE_DONOR_PLEDGES === "1";
