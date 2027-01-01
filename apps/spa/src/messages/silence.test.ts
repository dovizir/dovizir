// Three days of silence count as receipt: every catalogue says it, with the
// exact time, and none still says 48 hours or that silence never releases.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const LOCALES = ["en", "tr", "ar", "fa", "ur", "fa-AF", "ckb", "ps"];
const load = (l: string) => JSON.parse(readFileSync(join(__dirname, `${l}.json`), "utf8"));
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Object.values(v as object).flatMap(strings));

describe.each(LOCALES)("silence is receipt: %s", (l) => {
  const d = load(l);
  it("no toman text still gives 48 hours", () => {
    for (const s of strings(d.toman)) expect(s).not.toMatch(/48|۴۸|٤٨/);
  });
  it("every text about the deadline carries the exact time", () => {
    for (const k of ["meRelease", "meDispute", "otherRelease", "otherDispute", "before", "beforeDispute", "beforeCash"]) expect(d.toman.answer[k]).toContain("{time}");
    for (const k of ["tomanAnswer", "tomanAnswerDispute"]) expect(d.v1push.n[k].body).toContain("{time}");
    for (const k of ["before", "beforeDispute"]) expect(d.toman.answer[k]).toMatch(/3|۳/);
  });
  it("tells the two buttons and the two outcomes apart", () => {
    const a = d.toman.answer;
    expect(a.meRelease).not.toBe(a.meDispute);
    expect(a.otherRelease).not.toBe(a.otherDispute);
    // The texts that name the button use its own words.
    for (const k of ["before", "sentBack"]) expect(a[k]).toContain(a.notReceived);
    expect(d.toman.sale.notYet).toContain(a.notReceived);
  });
});
