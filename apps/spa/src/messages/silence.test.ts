// Three days of silence count as receipt: every catalogue says it, with the
// exact time, and no text promises a seller that only its own word lets the
// hawala go.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const LOCALES = ["en", "tr", "ar", "fa", "ur", "fa-AF", "ckb", "ps"] as const;
type Locale = (typeof LOCALES)[number];
const load = (l: string) => JSON.parse(readFileSync(join(__dirname, `${l}.json`), "utf8"));
const strings = (v: unknown, path = ""): [string, string][] =>
  typeof v === "string" ? [[path, v]] : Object.entries(v as object).flatMap(([k, x]) => strings(x, path ? `${path}.${k}` : k));

/**
 * What no text may promise, because silence counts too:
 *   - the hawala stays "until you say so" or "until they confirm";
 *   - it goes "only after you confirm", or never "without your confirmation";
 *   - "you received the toman" once a deal has ended.
 */
const PROMISE: Record<Locale, RegExp[]> = {
  en: [
    /\b(hawala|escrow|released?|held|stays?|share|goes|nothing|nobody)\b[^.;!?]*\b(until|unless|before) (you|they|he|she|the \w+) (say|confirm|answer|agree|tap)/i,
    /\bonly (after|when|once|if) (you|they|he|she|the \w+) (say|confirm|answer|agree|tap)/i,
    /\bwithout (your|their) (word|answer|confirmation|consent)/i,
    /\byou (have )?received the toman|^received and settled/i,
  ],
  tr: [/(siz|kendiniz) (söyleyene|onaylayana|yanıt verene) kadar/, /(ancak|yalnızca|sadece)[^.;:!?]*(onayladığınızda|onaylarsanız|onayınızdan sonra)/i, /(onayınız|yanıtınız) olmadan/, /tümeni aldınız|alındı ve kapatıldı/i],
  ar: [/حتى (تقول|تؤكد|تجيب)/, /(فقط|إلا) (بعد أن|عندما|إذا|إن) (تؤكد|تقول|أكدت|قلت)/, /(دون|بدون) (تأكيدك|إجابتك)/, /استلمت التومان و|وصل وسُوّي/],
  fa: [
    /تا (شما |خودتان |خود شما )?(بگویید|نگویید|نگفته‌اید|تأیید کنید|تأیید نکنید|تأیید نکرده‌اید)/,
    /(فقط|تنها)[^.؛:؟!]*(می‌رسد|می‌رود|آزاد)[^.؛:؟!]*تأیید کنید/,
    /بدون (تأیید|پاسخ) شما/,
    /تومان را گرفتید|رسید و تسویه شد/,
  ],
  "fa-AF": [
    /تا (شما |خودتان |خود شما )?(بگویید|نگویید|نگفته‌اید|تأیید کنید|تأیید نکنید|تأیید نکرده‌اید)/,
    /(فقط|تنها)[^.؛:؟!]*(می‌رسد|می‌رود|آزاد)[^.؛:؟!]*تأیید کنید/,
    /بدون (تأیید|جواب) شما/,
    /تومان را گرفتید|رسید و تصفیه شد/,
  ],
  ur: [/جب تک آپ[^۔؛:؟!]*(نہ (کہیں|بتائیں)|تصدیق نہ کریں)/, /(تب ہی|صرف تب|صرف اس وقت)[^۔؛:؟!]*(تصدیق کریں|بتائیں|کہیں)/, /آپ کی تصدیق کے بغیر/, /آپ کو تومان مل گیا|موصول اور طے شدہ/],
  ckb: [/تا (خۆت |تۆ )?(بڵێیت|نەڵێیت|پشتڕاستی? ?(بکەیتەوە|نەکەیتەوە))/, /تەنها (دوای|کاتێک|ئەگەر)[^.؛:؟!]*پشتڕاستی? ?بکەیتەوە/, /بەبێ (وەڵام|پشتڕاستکردنەوە)ی تۆ/, /تمەنەکەت وەرگرت|گەیشت و یەکلاکرایەوە/],
  ps: [/تر هغه[^.؛:؟!]*(ووایاست|ووایئ|تایید کړئ)/, /یوازې[^.؛:؟!]*(ځي|خوشې)[^.؛:؟!]*تایید کړئ/, /ستاسو له (تایید|ځواب) پرته/, /تومان مو ترلاسه کړ|ورسېد او تصفیه شو/],
};
const promises = (l: Locale, s: string) => PROMISE[l].some((p) => p.test(s));
/** Products with an escrow and a rule of their own, where these sentences are true;
 *  and the maintainer app's alerts, which repeat until somebody has seen them. */
const OTHER_PRODUCTS = /^(market|shopping|maintainer\.push)\./;

/** What the patterns above must catch: "until you say", "only after you confirm" and "you received it". */
const CAUGHT: Record<Locale, string[]> = {
  en: [
    "Confirm with your fingerprint: your hawala goes into escrow until you say the toman arrived.",
    "Each part's share goes to your sarraf only after you confirm that part arrived.",
    "Done. You received the toman and the hawala left escrow.",
    "Nothing leaves escrow before you confirm.",
    "The hawala stays in escrow unless the representative confirms.",
    "It is released only once they say it arrived.",
    "Your hawala never goes without your confirmation.",
    "Received and settled",
  ],
  tr: ["tümenin geldiğini siz söyleyene kadar havaleniz emanette kalır.", "Her parçanın payı, ancak o parçanın geldiğini onayladığınızda sarrafınıza geçer.", "Tamamlandı. Tümeni aldınız ve havale emanetten çıktı."],
  ar: ["تبقى حوالتك في الضمان حتى تقول إن التومان وصل.", "حصة كل جزء تذهب إلى صرافك فقط بعد أن تؤكد وصول ذلك الجزء.", "تمّ. استلمت التومان وخرجت الحوالة من الضمان."],
  fa: ["حوالهٔ شما در امانت می‌ماند تا خودتان بگویید تومان رسید.", "سهم هر قسمت فقط وقتی به صراف می‌رسد که شما رسیدن آن قسمت را تأیید کنید.", "انجام شد. تومان را گرفتید و حواله از امانت بیرون رفت."],
  "fa-AF": ["حوالهٔ شما در امانت می‌ماند تا خودتان بگویید تومان رسید.", "سهم هر بخش تنها وقتی به صراف می‌رسد که شما رسیدن آن بخش را تأیید کنید.", "انجام شد. تومان را گرفتید و حواله از امانت بیرون رفت."],
  ur: ["جب تک آپ نہ کہیں کہ تومان پہنچ گیا، آپ کا حوالہ امانت میں رہے گا۔", "ہر حصے کا حصہ آپ کے صراف کو تب ہی جاتا ہے جب آپ اس حصے کے پہنچنے کی تصدیق کریں۔", "مکمل۔ آپ کو تومان مل گیا اور حوالہ امانت سے نکل گیا۔"],
  ckb: ["حەوالەکەت لە ئەمانەتدا دەمێنێتەوە تا خۆت بڵێیت تمەن گەیشت.", "پشکی هەر بەشێک تەنها دوای ئەوەی پشتڕاستی بکەیتەوە ئەو بەشە گەیشتووە دەچێت بۆ سەڕافەکەت.", "تەواو بوو. تمەنەکەت وەرگرت و حەوالەکە لە ئەمانەت دەرچوو."],
  ps: ["ستاسو حواله تر هغه په امانت کې پاتې کېږي چې تاسو ووایاست تومان راورسېد.", "د هرې برخې ونډه صراف ته یوازې هغه وخت ځي چې تاسو د هغې برخې رسېدل تایید کړئ.", "بشپړ شو. تومان مو ترلاسه کړ او حواله له امانت څخه ووته."],
};

const CASH: Record<Locale, string> = { en: "Cash", tr: "Nakit", ar: "النقد", fa: "نقد", ur: "نقد", "fa-AF": "نقد", ckb: "نەختینە", ps: "نغدې" };

describe.each(LOCALES)("silence is receipt: %s", (l) => {
  const d = load(l);
  const a = d.toman.answer;

  it("no toman text still gives 48 hours", () => {
    for (const [k, s] of strings(d.toman)) expect(s, k).not.toMatch(/48|۴۸|٤٨/);
  });

  it("every text about the deadline carries the exact time", () => {
    for (const k of ["meRelease", "meDispute", "otherRelease", "otherDispute", "ownerRelease", "ownerDispute", "waitingFirst", "before", "beforeDispute", "beforeCash"]) expect(a[k], k).toContain("{time}");
    for (const k of ["tomanAnswer", "tomanAnswerDispute", "tomanAnswerOwner"]) expect(d.v1push.n[k].body, k).toContain("{time}");
    for (const k of ["before", "beforeDispute", "sellerBefore", "ownerBefore"]) expect(a[k], k).toMatch(/3|۳/);
  });

  it("tells the two buttons and the two outcomes apart", () => {
    expect(a.meRelease).not.toBe(a.meDispute);
    expect(a.otherRelease).not.toBe(a.otherDispute);
    expect(a.ownerRelease).not.toBe(a.ownerDispute);
    // The texts that name the button use its own words.
    for (const k of ["before", "sentBack", "sellerBefore", "ownerBefore", "passed", "counted"]) expect(a[k], k).toContain(a.notReceived);
    expect(d.toman.sale.notYet).toContain(a.notReceived);
    expect(d.v1push.n.tomanCounted.body).toContain(a.notReceived);
  });

  it("before hawala goes into escrow: three days, what silence does, and that cash is never released by it", () => {
    for (const k of ["sellerBefore", "ownerBefore"]) expect(a[k], k).toContain(CASH[l]);
    // Silence counted it, which is not the same as somebody confirming it.
    for (const s of [d.toman.large.partState, d.toman.dispute.state]) expect(s.counted).not.toBe(s.confirmed);
    expect(d.toman.dispute.result.silence).not.toBe(d.toman.dispute.result.paid);
  });

  it("no text promises that only the receiver's own word releases the hawala", () => {
    for (const s of CAUGHT[l]) expect(promises(l, s), s).toBe(true);
    const found = strings(d).filter(([k, s]) => !OTHER_PRODUCTS.test(k) && promises(l, s));
    expect(found).toEqual([]);
  });
});
