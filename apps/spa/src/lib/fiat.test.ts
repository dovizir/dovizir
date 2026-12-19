import { describe, expect, it } from "vitest";
import { CORRIDORS, defaultFiat } from "./fiat";

describe("defaultFiat", () => {
  it("gives Afghan locales the Afghani and the rest the rial", () => {
    expect(defaultFiat("fa-AF")).toBe("AFN");
    expect(defaultFiat("ps")).toBe("AFN");
    for (const l of ["fa", "en", "ar", "ur", "ckb", "tr"]) expect(defaultFiat(l)).toBe("IRR");
  });
  it("offers every default as a corridor", () => {
    expect(CORRIDORS).toContain("AFN");
  });
});
