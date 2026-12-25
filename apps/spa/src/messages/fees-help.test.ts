import { describe, expect, it } from "vitest";
import ar from "./ar.json";
import ckb from "./ckb.json";
import en from "./en.json";
import faAF from "./fa-AF.json";
import fa from "./fa.json";
import ps from "./ps.json";
import tr from "./tr.json";
import ur from "./ur.json";

// A decertified desk loses gas sponsorship: the fees article must never again
// tell a certified desk that it "no longer needs CELO".
const stale: Record<string, [unknown, RegExp]> = {
  en: [en, /no longer need CELO/],
  fa: [fa, /دیگر به CELO نیازی ندارید/],
  "fa-AF": [faAF, /دیگر به CELO نیاز ندارید/],
  ar: [ar, /فلا تحتاج إلى CELO/],
  ur: [ur, /CELO کی ضرورت نہیں رہتی/],
  ckb: [ckb, /ئیتر پێویستت بە CELO نییە/],
  ps: [ps, /نور CELO ته اړتیا نه لرئ/],
  tr: [tr, /CELO'ya ihtiyacınız kalmaz/],
};

describe("desk fees help", () => {
  it.each(Object.keys(stale))("%s does not say a certified desk can drop CELO", (locale) => {
    const [messages, claim] = stale[locale];
    expect(JSON.stringify(messages)).not.toMatch(claim);
  });
  it("tells the desk to keep some CELO", () => {
    expect(JSON.stringify(en)).toMatch(/keep a little CELO on the desk account/);
  });
});
