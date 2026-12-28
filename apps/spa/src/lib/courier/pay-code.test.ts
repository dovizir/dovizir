import { describe, expect, it } from "vitest";
import { courierPayCode, parseCourierPayCode } from "./pay-code";

const PAYEE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

describe("courier offline pay code", () => {
  it("round-trips the account without ever reading as an address", () => {
    const code = courierPayCode(PAYEE);
    expect(code).not.toMatch(/0x/i);
    expect(parseCourierPayCode(`  ${code} `)).toBe(PAYEE);
  });

  it("refuses anything else", () => {
    for (const s of ["", PAYEE, "@ali", "dvzp1:abc", "dvzp1:" + "!".repeat(27)]) expect(parseCourierPayCode(s)).toBeNull();
  });
});
