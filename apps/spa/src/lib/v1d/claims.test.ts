import { describe, expect, it } from "vitest";
import { claimStatus, noShare, safeLink } from "./claims";

const DAY = 86_400;
const c = (o: Partial<{ withdrawn: boolean; paid: bigint }> = {}) => ({ filedAt: 1000n, withdrawn: false, amount: 10n, paid: 0n, ...o });

describe("cost claims", () => {
  it("is voting for seven days, then rejected, owed or paid", () => {
    expect(claimStatus(c(), true, 1000 + 7 * DAY - 1)).toBe("voting");
    expect(claimStatus(c(), true, 1000 + 7 * DAY)).toBe("rejected");
    expect(claimStatus(c(), false, 1000 + 7 * DAY)).toBe("owed");
    expect(claimStatus(c({ paid: 4n }), false, 1000 + 7 * DAY)).toBe("owed");
    expect(claimStatus(c({ paid: 10n }), false, 1000 + 7 * DAY)).toBe("paid");
    expect(claimStatus(c({ withdrawn: true }), false, 0)).toBe("withdrawn");
  });

  it("never rounds a third up", () => {
    expect(noShare(1n, 3n)).toBe("33.3");
    expect(noShare(1n, 2n)).toBe("50");
    expect(noShare(5n, 0n)).toBe("0");
  });

  it("links only to https", () => {
    expect(safeLink("https://dovizir.example/a.pdf")).toBe("https://dovizir.example/a.pdf");
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(safeLink("http://x.example")).toBeNull();
    expect(safeLink("not a link")).toBeNull();
  });
});
