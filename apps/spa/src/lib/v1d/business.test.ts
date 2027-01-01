import { describe, expect, it } from "vitest";
import { NO_BUSINESS_DETAILS, type BusinessDetails } from "@dovizir/sdk";
import { BusinessError, readBusiness, sendProblem, typedFrom, yearFor, yearFrom } from "./business";

const GIVEN: BusinessDetails = {
  name: "صرافی نمونه", address: "تهران، خیابان فردوسی، پلاک ۱۲", phone: "+982188123456", since: 2016,
  website: "https://sarrafi-nemooneh.com/", telegram: "sarrafi_nemooneh", instagram: "",
};

describe("years", () => {
  it("are typed and shown in the calendar of the language, and stored as Gregorian", () => {
    for (const l of ["fa", "fa-AF", "ps"]) {
      expect(yearFrom("1395", l)).toBe(2016);
      expect(yearFrom("۱۳۹۵", l)).toBe(2016);
      expect(yearFrom("2016", l)).toBe(2016);
      expect(yearFor(2016, l)).toBe("1395");
    }
    for (const l of ["en", "ar", "tr", "ur", "ckb"]) {
      expect(yearFrom("٢٠١٦", l)).toBe(2016);
      expect(yearFor(2016, l)).toBe("2016");
      expect(yearFrom("1395", l)).toBe(1395); // no year of a business here: refused below
    }
  });

  it("a year shown again is the year that was stored", () => {
    for (let y = 1921; y <= 2027; y++) for (const l of ["fa", "en"]) expect(yearFrom(yearFor(y, l), l)).toBe(y);
  });

  it("anything else is no year", () => {
    for (const t of ["", "16", "20161", "two", "-201", "2 16", "20.6"]) expect(yearFrom(t, "fa"), t).toBe(0);
  });
});

describe("what was typed", () => {
  it("becomes the one spelling", () => {
    const typed = { ...typedFrom(null, "fa"), name: "  صرافی   نمونه ", address: "تهران،\nخیابان فردوسی، پلاک ۱۲", phone: "۰۰۹۸ ۲۱ ۸۸۱۲-۳۴۵۶", since: "۱۳۹۵", website: "sarrafi-nemooneh.com", telegram: "https://t.me/s/sarrafi_nemooneh" };
    expect(readBusiness(typed, "fa", 2027)).toEqual({ details: GIVEN, bad: [] });
  });

  it("sent again untouched is the same", () => {
    for (const l of ["fa", "ar", "en"]) expect(readBusiness(typedFrom(GIVEN, l), l, 2027)).toEqual({ details: GIVEN, bad: [] });
  });

  it("names every field that needs another look", () => {
    expect(readBusiness(typedFrom(null, "en"), "en", 2027).bad).toEqual(["name", "address", "phone", "since", "page"]);
    expect(readBusiness({ ...typedFrom(GIVEN, "en"), since: "2028", phone: "02188123456", website: "http://10.0.0.1" }, "en", 2027).bad.sort()).toEqual(["phone", "since", "website"]);
    expect(typedFrom(NO_BUSINESS_DETAILS, "fa").since).toBe("");
  });
});

describe("why it was not stored", () => {
  it("each reason a person can act on has its own words", () => {
    expect(sendProblem(new BusinessError(401, "stale signature"))).toBe("clock");
    expect(sendProblem(new BusinessError(401, "signature does not match the sarraf"))).toBe("other");
    expect(sendProblem(new BusinessError(429, "changed too often today"))).toBe("often");
    expect(sendProblem(new BusinessError(503))).toBe("unavailable");
    expect(sendProblem(new Error("User rejected the request"))).toBe("other");
  });
});
