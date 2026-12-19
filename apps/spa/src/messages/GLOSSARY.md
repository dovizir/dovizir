# Message glossary

The core product terms, one agreed word per locale. `en.json` is the source,
`fa.json` the most carefully written catalogue; every other locale applies the
words below so the same thing is called the same name on every screen.

Fixed in every locale: **Dovizir**, **USDT**, **Celo**, and every `{placeholder}`
and ICU `plural`/`select` structure (checked by `scripts/check-placeholders.mjs`).
"IOU" is retired from user-visible text (see `scripts/lint-messages.mjs`); the
instrument is the *hawala*.

| Term (en) | fa | fa-AF (Dari) | ur | ckb (Sorani) | ps | tr | ar |
|---|---|---|---|---|---|---|---|
| wallet | کیف پول | کیف پول | والیٹ | جزدان | بټوه | cüzdan | المحفظة |
| balance | موجودی | موجودی | بیلنس | باڵانس | بیلانس | bakiye | الرصيد |
| sarraf | صراف | صراف | صرّاف | سەڕاف | صراف | sarraf | الصرّاف |
| desk (sarraf's shop) | صرافی | صرافی | صرّافی دکان / ڈیسک | سەڕافخانە | صرافي | sarraf masası | محل الصرافة |
| cash in | شارژ اعتبار | واریز پول نقد | رقم جمع کروائیں | دانانی پارە | پیسې جمع کول | para yatır | إيداع نقدي |
| cash out | نقد کردن | گرفتن پول نقد | رقم نکلوائیں | ڕاکێشانی پارە | پیسې ایستل | para çek | سحب نقدي |
| pay | پرداخت | پرداخت | ادائیگی / ادا کریں | پارەدان | تادیه / ورکړه | ödeme / öde | الدفع / ادفع |
| receive | دریافت | دریافت | وصول کریں | وەرگرتن | ترلاسه کول | al / teslim al | الاستلام / استلم |
| fee | کارمزد | کمیشن | فیس | کرێ | کمیشن | komisyon | العمولة |
| rate | نرخ | نرخ | ریٹ | نرخ | نرخ | kur | السعر |
| quote | نرخ پیشنهادی | نرخ پیشنهادی | ریٹ کی پیشکش | نرخی پێشنیارکراو | وړاندیز شوی نرخ | teklif | عرض السعر |
| order | سفارش | درخواست | آرڈر | داواکاری | غوښتنه | talep | الطلب |
| receipt | رسید | رسید | رسید | پسووڵە | رسید | dekont | الإيصال |
| recovery | بازیابی | بازیابی | بحالی | گەڕاندنەوە | بیا ترلاسه کول | kurtarma | الاسترداد |
| passkey | کلید عبور | کلید عبور | پاس کی | پاسکی | پاسکي | geçiş anahtarı | مفتاح المرور |
| member | عضو | عضو | رکن | ئەندام | غړی | üye | العضو |
| KYC level | سطح احراز هویت | سطح تصدیق هویت | تصدیق کی سطح | ئاستی ناساندن | د پېژندنې کچه | kimlik doğrulama seviyesi | مستوى التحقق من الهوية |
| certified | دارای گواهی | تأییدشده | تصدیق شدہ | پەسەندکراو | تایید شوی | onaylı | معتمد |
| backing | پشتوانه | پشتوانه | ضمانت | پاڵپشت | تضمین | teminat | الغطاء |
| hawala (ex-IOU) | حواله | حواله | حوالہ | حەوالە | حواله | havale | الحوالة |
| digital dollar | دلار دیجیتال | دالر دیجیتال | ڈیجیٹل ڈالر | دۆلاری دیجیتاڵ | ډیجیټل ډالر | dijital dolar | الدولار الرقمي |

## Notes on choices

- **fa-AF**: Afghanistan Dari, not Iranian Persian. «دالر» (not «دلار»), «کمیشن» for a
  hawala fee (what Afghan sarrafs say; «کارمزد» reads Iranian), «واریز/گرفتن پول نقد»
  instead of the Iranian top-up idiom «شارژ اعتبار», «تصدیق هویت» over «احراز هویت»,
  «درخواست» over «سفارش» for an order, and no rial («ریالی») references.
- **ur**: Urdu everyday banking words («رقم جمع کروائیں/نکلوائیں», «ریٹ», «فیس»);
  Persian-only words such as «پشتوانہ» replaced with «ضمانت». Urdu letters ٹ ڈ ڑ ں ے ھ.
- **ckb**: Sorani, Iraqi-Kurdistan banking words («دانان/ڕاکێشانی پارە»); Kurdish letters
  ێ ۆ ڕ ڵ ڤ ە, no Arabic ة/ي/ك endings; «سەڕاف» in native spelling.
- **ps**: Afghan Pashto; «کمیشن» and «صراف» as used in hawala markets; Pashto letters
  ټ ډ ړ ږ ښ ګ ڼ ې ۍ. «تضمین» for backing (financial guarantee, not «ملاتړ» = support).
- **tr**: "sarraf" and "havale" are native Turkish; "kur" for an exchange rate,
  "dekont" for a bank-transfer receipt, "komisyon" for the fee.
- **ar**: Modern Standard Arabic kept plain for Iraqi readers; «إيداع/سحب نقدي» rather than
  the phone top-up idiom «شحن رصيد»; «العمولة» is the word a صرّاف charges.
- Where a term above could not be applied with confidence, the string was left as it
  was and listed in the PR for native review.
