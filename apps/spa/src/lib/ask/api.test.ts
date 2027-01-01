import { afterEach, describe, expect, it, vi } from "vitest";
import { missingField, sendSarrafRequest, withVisitorContact } from "./api";

const input = { city: "Herat", sarrafName: "Ahmad", sarrafContact: "", visitorContact: "", mayTellSarraf: false, topic: "" };

describe("missingField", () => {
  it("wants a letter or a digit in the city, then in the name", () => {
    expect(missingField({ city: "", sarrafName: "" })).toBe("city");
    expect(missingField({ city: " - ", sarrafName: "x" })).toBe("city");
    expect(missingField({ city: "مشهد", sarrafName: " " })).toBe("sarrafName");
    expect(missingField({ city: "مشهد", sarrafName: "صرافی ۲" })).toBeNull();
  });
});

describe("withVisitorContact", () => {
  it("keeps the tick while there is a contact, and never sets it", () => {
    const ticked = { ...input, visitorContact: "a@b.org", mayTellSarraf: true };
    expect(withVisitorContact(ticked, "c@b.org")).toMatchObject({ visitorContact: "c@b.org", mayTellSarraf: true });
    const emptied = withVisitorContact(ticked, " ");
    expect(emptied.mayTellSarraf).toBe(false);
    expect(withVisitorContact(emptied, "a@b.org").mayTellSarraf).toBe(false);
  });
});

describe("sendSarrafRequest", () => {
  afterEach(() => void vi.unstubAllGlobals());
  it.each([
    [201, "ok"],
    [429, "errLimit"],
    [503, "errClosed"],
    [400, "errFailed"],
    [500, "errFailed"],
  ])("status %i gives %s", async (status, out) => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status }));
    expect(await sendSarrafRequest(input)).toBe(out);
  });
  it("no connection gives errFailed", async () => {
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("offline")));
    expect(await sendSarrafRequest(input)).toBe("errFailed");
  });
});
