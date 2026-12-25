#!/usr/bin/env node
/**
 * Sponsor check — the on-chain sponsor must be the sarraf whose invite the
 * user accepted. A different sarraf that grabbed the address first gets a
 * warning and never the recovery opt-in.
 *
 * Run: node src/lib/onboarding/sponsor-check.test.mjs
 */
import { checkSponsor, mayOptInRecovery, confirmMatches } from "./sponsor-check.mjs";

let pass = 0;
const failures = [];
const eq = (actual, expected, what) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) pass++;
  else failures.push(`${what}\n      expected ${e}\n      actual   ${a}`);
};

const A = "0x00000000000000000000000000000000000000A1";
const B = "0x00000000000000000000000000000000000000b2";
const ZERO = "0x0000000000000000000000000000000000000000";

eq(checkSponsor({ sponsor: undefined, invited: A }), "pending", "no sponsor yet: pending");
eq(checkSponsor({ sponsor: ZERO, invited: A }), "pending", "zero sponsor: pending");
eq(checkSponsor({ sponsor: A.toLowerCase(), invited: A }), "match", "same sarraf, any case: match");
eq(checkSponsor({ sponsor: B, invited: A }), "mismatch", "another sarraf grabbed the address: mismatch");
eq(checkSponsor({ sponsor: B, invited: null }), "unknown", "no invite on this device: unknown, no warning");
eq(checkSponsor({ sponsor: B, invited: "garbage" }), "unknown", "malformed invite: unknown");
eq(checkSponsor({ sponsor: "0x123", invited: A }), "pending", "malformed sponsor fails closed to pending");

eq(mayOptInRecovery({ sponsor: A, invited: A }), true, "opt in to the invited sarraf");
eq(mayOptInRecovery({ sponsor: B, invited: A }), false, "never opt in to a grabber");
eq(mayOptInRecovery({ sponsor: B, invited: null }), false, "never opt in without an invite");
eq(mayOptInRecovery({ sponsor: ZERO, invited: A }), false, "never opt in before approval");

eq(confirmMatches("leave", "LEAVE"), true, "case-insensitive confirm");
eq(confirmMatches("  خروج ", "خروج"), true, "trimmed confirm in Persian");
eq(confirmMatches("leav", "LEAVE"), false, "partial word refused");
eq(confirmMatches("", ""), false, "an empty phrase never confirms");

if (failures.length) {
  console.error(`sponsor-check: ${failures.length} FAILED, ${pass} passed\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log(`sponsor-check: ${pass} passed`);
