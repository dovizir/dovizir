import { describe, expect, it } from "vitest";
import { CORRIDORS, defaultFiat } from "./fiat";

describe("defaultFiat", () => {
  it("gives Afghan locales the Afghani, Turkish the lira and the rest the rial", () => {
    expect(defaultFiat("fa-AF")).toBe("AFN");
    expect(defaultFiat("ps")).toBe("AFN");
    expect(defaultFiat("tr")).toBe("TRY");
    for (const l of ["fa", "en", "ar", "ur", "ckb"]) expect(defaultFiat(l)).toBe("IRR");
  });
  it("offers every default as a corridor", () => {
    expect(CORRIDORS).toContain("AFN");
    expect(CORRIDORS).toContain("TRY");
  });
});
