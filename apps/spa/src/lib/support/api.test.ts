import { describe, expect, it } from "vitest";
import { parsePledgeUsd } from "./api";

describe("parsePledgeUsd", () => {
  it("takes whole dollars, with separators", () => {
    expect(parsePledgeUsd("500")).toBe(500);
    expect(parsePledgeUsd(" $1,500 ")).toBe(1500);
    expect(parsePledgeUsd("10٬000")).toBe(10000);
  });
  it("refuses everything else", () => {
    for (const s of ["", "0", "-5", "1.5", "abc", "1e3", "10000001", "9999999999"]) expect(parsePledgeUsd(s)).toBeNull();
  });
});
