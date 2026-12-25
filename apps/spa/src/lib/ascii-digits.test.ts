import { describe, expect, it } from "vitest";
import { toAsciiDigits } from "./ascii-digits";

describe("toAsciiDigits", () => {
  it("maps Persian digits and the Arabic decimal separator", () => {
    expect(toAsciiDigits("۱۲۳٫۵۰")).toBe("123.50");
  });
  it("maps Arabic-Indic digits", () => {
    expect(toAsciiDigits("٠١٢٣٤٥٦٧٨٩")).toBe("0123456789");
  });
  it("keeps the length (the caret must not move) and leaves ASCII alone", () => {
    for (const s of ["۰٫۰۰", "12.5", "abc", "۹9٩"]) expect(toAsciiDigits(s)).toHaveLength(s.length);
    expect(toAsciiDigits("12.5")).toBe("12.5");
  });
});
