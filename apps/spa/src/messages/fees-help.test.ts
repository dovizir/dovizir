import { describe, expect, it } from "vitest";
import ar from "./ar.json";
import ckb from "./ckb.json";
import en from "./en.json";
import faAF from "./fa-AF.json";
import fa from "./fa.json";
import ps from "./ps.json";
import tr from "./tr.json";
import ur from "./ur.json";

// Each sarraf pays its members' network fees from its own balance. No catalogue
// may still say that Dovizir pays them, or send a desk to buy CELO for them.
const stale: Record<string, [unknown, RegExp]> = {
  en: [en, /Dovizir (pays|covers) [^"]*network fees|Dovizir pays the network fees|Add CELO/],
  fa: [fa, /کارمزد شبکه با دویزیر|Dovizir کارمزد شبکه|CELO بگذارید/],
  "fa-AF": [faAF, /کارمزد شبکه را دویزیر|Dovizir هزینهٔ شبکه|CELO بگذارید/],
  ar: [ar, /دوفيزير يتحمّل|يدفع Dovizir رسوم الشبكة|أضف CELO/],
  ur: [ur, /فیس دویزیر ادا|نیٹ ورک فیس Dovizir ادا|CELO رکھیں/],
  ckb: [ckb, /دۆڤیزیر تێچووی|Dovizir کرێی تۆڕ|CELO بۆ کرێی تۆڕ زیاد/],
  ps: [ps, /لګښت دویزیر|Dovizir ستاسو د صرافۍ او ستاسو د غړو|CELO واچوئ/],
  tr: [tr, /ağ ücretlerini Dovizir|CELO ekleyin/],
};

describe("who pays the network fees", () => {
  it.each(Object.keys(stale))("%s does not say Dovizir pays them", (locale) => {
    const [messages, claim] = stale[locale];
    expect(JSON.stringify(messages)).not.toMatch(claim);
  });
  it("the desk's fees article says the desk pays, and members nothing", () => {
    expect(en.v1help.desk.fees.body).toMatch(/your members pay nothing/);
  });
});
