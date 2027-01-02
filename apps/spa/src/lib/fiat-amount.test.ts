import { describe, expect, it } from "vitest";
import { recoverTypedDataAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildFirmQuoteTypedData, buildIndicativeRateTypedData } from "@dovizir/sdk";
import { bankAppRial, fiatKeystroke, fiatUnit, formatFiatAmount, parseFiatInput, toTypedAmount } from "./fiat-amount";
import { deskSuggestedFiat } from "./ramp";
import { createTranslator } from "use-intl";
import { locales } from "@/i18n/config";
import { messagesFor } from "@/i18n/messages";
import { toAsciiDigits } from "./ascii-digits";

describe("typed toman → signed rial", () => {
  it("102,000 toman is 1,020,000 rial, in every digit script", () => {
    for (const typed of ["102000", "102,000", "102 000", "۱۰۲۰۰۰", "۱۰۲٬۰۰۰", "١٠٢٠٠٠", "١٠٢٬٠٠٠"]) {
      expect(parseFiatInput(typed, "IRR"), typed).toBe("1020000");
    }
  });

  it("leaves other currencies as typed", () => {
    expect(parseFiatInput("70", "AFN")).toBe("70");
    expect(parseFiatInput("102,000", "TRY")).toBe("102000");
  });

  it("refuses what is not a whole positive number — never drops a decimal point (×10)", () => {
    for (const typed of ["102000.5", "102000.0", "۱۰۲۰۰۰٫۵", "", "0", "-5", "1e5", "102000 rial"]) {
      expect(parseFiatInput(typed, "IRR"), typed).toBeNull();
    }
    expect(fiatKeystroke("102000.")).toBeNull();
    expect(fiatKeystroke("۱۰۲٬۰۰۰")).toBe("102000");
    expect(fiatKeystroke("")).toBe("");
  });

  it("signs the rial figures in the EIP-712 rate and quote", async () => {
    const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const contract = `0x${"22".repeat(20)}` as Hex;
    const rate = buildIndicativeRateTypedData({
      sarraf: account.address,
      fiat: "IRR",
      buyRate: parseFiatInput("100,000", "IRR")!,
      sellRate: parseFiatInput("102,000", "IRR")!,
      minUsdt: "1",
      maxUsdt: "2000",
      effectiveFrom: 1n,
      nonce: 1n,
    }, 42220, contract);
    expect(rate.message).toMatchObject({ fiat: "IRR", buyRate: "1000000", sellRate: "1020000" });
    const signature = await account.signTypedData(rate);
    expect(await recoverTypedDataAddress({ ...rate, signature })).toBe(account.address);
    // What is read back shows exactly what was typed.
    expect(formatFiatAmount(rate.message.sellRate as string, "IRR", "en")).toBe("102,000 Toman");

    const quote = buildFirmQuoteTypedData({
      sarraf: account.address,
      customer: contract,
      direction: "on-ramp",
      usdtAmount: "1000000",
      fiatAmount: parseFiatInput("۱۰۲٬۰۰۰", "IRR")!,
      validUntil: 2n,
      quoteId: `0x${"33".repeat(32)}`,
      nonce: 1n,
    }, 42220, contract);
    expect(quote.message).toMatchObject({ fiatAmount: "1020000" });
  });

  it("round-trips: stored → shown/pre-filled → signed again is unchanged", () => {
    for (const toman of ["1", "9", "10", "102000", "20000000", "123456789012"]) {
      const stored = parseFiatInput(toman, "IRR")!;
      expect(toTypedAmount(stored, "IRR")).toBe(toman);
      expect(parseFiatInput(formatFiatAmount(stored, "IRR", "en").replace(" Toman", ""), "IRR")).toBe(stored);
    }
  });

  it("the desk's suggested quote is a whole toman, shown as it will be signed", () => {
    const suggested = deskSuggestedFiat("off-ramp", 30_000_000n, { buyRate: "1000000" })!;
    const signed = parseFiatInput(toTypedAmount(suggested, "IRR"), "IRR")!;
    expect(formatFiatAmount(signed, "IRR", "en")).toBe(formatFiatAmount(suggested, "IRR", "en", { approx: true }));
  });
});

describe("display", () => {
  it("shows IRR as toman, with the unit, in every locale", () => {
    for (const locale of locales) {
      const shown = formatFiatAmount("200000000", "IRR", locale);
      expect(shown, locale).toContain(fiatUnit("IRR", locale));
      expect(shown, locale).not.toContain("IRR");
    }
    expect(formatFiatAmount("200000000", "IRR", "en")).toBe("20,000,000 Toman");
    expect(formatFiatAmount("200000000", "IRR", "fa")).toBe("۲۰٬۰۰۰٬۰۰۰ تومان");
  });

  it("keeps an odd rial exactly (never rounds a stored amount)", () => {
    expect(formatFiatAmount("41004005", "IRR", "en")).toBe("4,100,400.5 Toman");
    expect(formatFiatAmount("41004005", "IRR", "fa")).toBe("۴٬۱۰۰٬۴۰۰٫۵ تومان");
    expect(formatFiatAmount("5", "IRR", "en")).toBe("0.5 Toman");
    expect(formatFiatAmount("10.5", "IRR", "en")).toBe("1.05 Toman");
    expect(formatFiatAmount("9007199254740993", "IRR", "en")).toBe("900,719,925,474,099.3 Toman");
  });

  it("leaves other currencies unchanged, and never invents a figure", () => {
    expect(formatFiatAmount("70500", "AFN", "fa-AF")).toBe("70,500 AFN");
    expect(formatFiatAmount("40", "TRY", "fa")).toBe("40 TRY");
    expect(formatFiatAmount("35000", "TRY", "en")).toBe("35,000 TRY");
    expect(formatFiatAmount("35000", "TRY", "tr")).toBe("35.000 TRY"); // "35,000" reads as thirty-five there
    expect(formatFiatAmount("", "IRR", "en")).toBe("— Toman");
  });
});

describe("the rial to type in a bank app", () => {
  it("is exactly ten times the toman, in every locale", () => {
    for (const toman of ["1", "9", "10", "999", "15000000", "292000000", "900719925474099301"]) {
      for (const locale of locales) {
        const shown = bankAppRial(toman, locale)!;
        expect(toAsciiDigits(shown).replace(/\D/g, ""), `${locale} ${toman}`).toBe(`${toman}0`);
      }
    }
    expect(bankAppRial("292000000", "en")).toBe("2,920,000,000");
    expect(bankAppRial("292000000", "fa")).toBe("۲٬۹۲۰٬۰۰۰٬۰۰۰");
  });

  it("reaches the message whole, and never invents a figure", () => {
    for (const locale of locales) {
      const t = createTranslator({ locale, messages: messagesFor(locale) as never }) as unknown as (k: string, v: object) => string;
      expect(toAsciiDigits(t("toman.large.bankAppRial", { n: bankAppRial("292000000", locale) })).replace(/\D/g, ""), locale).toBe("2920000000");
    }
    for (const bad of ["", "1.5", "-3", "abc"]) expect(bankAppRial(bad, "en")).toBeNull();
  });
});
