// The payment check code. Paying a sarraf, each phone works it out from the
// sarraf's public address, so a server that swaps it cannot make two phones
// agree. Between members the payer does not know the address: both phones show
// the server's keyed code, which catches a wrong recipient, not a dishonest server.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { describe, expect, it } from "vitest";
import { formatCheckCode, getChainId, paymentCheckCode } from "@dovizir/sdk";
import { CheckCode, CodeDigits } from "@/components/check-code";
import { V1hConfirmPayment } from "@/components/v1h-confirm-payment";
import en from "@/messages/en.json";
import fa from "@/messages/fa.json";

const PAYEE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SWAPPED = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const render = (locale: "en" | "fa", node: React.ReactElement) =>
  renderToStaticMarkup(
    createElement(IntlProvider, { locale, messages: locale === "en" ? en : fa, timeZone: "UTC", children: node }),
  );
const textOf = (html: string, testid: string) => html.match(new RegExp(`data-testid="${testid}"[^>]*>([^<]*)<`))?.[1];

/** The payer's confirmation, built from what the indexer answered. */
const payerPage = (locale: "en" | "fa", r: { account?: `0x${string}`; code: string | null }) =>
  render(
    locale,
    createElement(V1hConfirmPayment, {
      me: SWAPPED,
      // The same name and sarraf whatever the account: only the code differs.
      recipient: { ref: "r1", handle: "ali-shop", sarraf: { slug: "s-000000000000", name: "Golestan" }, ...r },
      amount: 1_000_000n,
      memo: "",
      onCancel: () => {},
      onConfirm: () => {},
    }),
  );
const payerSees = (locale: "en" | "fa", account: `0x${string}`) => textOf(payerPage(locale, { account, code: null }), "confirm-code");
/** The sarraf's own pay code, from its own wallet's address. */
const payeeSees = (locale: "en" | "fa") => textOf(render(locale, createElement(CheckCode, { address: PAYEE, testid: "my-check-code" })), "my-check-code");

describe("payment check code", () => {
  it.each(["en", "fa"] as const)("a member's: the payer and the payee see the same server code, never one that gives the address away (%s)", (locale) => {
    const own = textOf(render(locale, createElement(CodeDigits, { code: "482913", testid: "my-check-code" })), "my-check-code");
    for (const account of [undefined, PAYEE] as const) {
      const page = payerPage(locale, { account, code: "482913" });
      expect(textOf(page, "confirm-code")).toBe(own);
      expect(page).not.toContain(formatCheckCode(paymentCheckCode(getChainId(), PAYEE), locale));
    }
  });

  it.each(["en", "fa"] as const)("a sarraf's: the two phones agree, and a swapped address shows a different code (%s)", (locale) => {
    expect(payerSees(locale, PAYEE)).toBe(payeeSees(locale));
    expect(payerSees(locale, SWAPPED)).toBeDefined();
    expect(payerSees(locale, SWAPPED)).not.toBe(payeeSees(locale));
  });

  it("is two groups of three digits, Persian digits in fa", () => {
    expect(payeeSees("en")).toMatch(/^\d{3} \d{3}$/);
    expect(payeeSees("fa")).toMatch(/^[۰-۹]{3} [۰-۹]{3}$/);
    expect(formatCheckCode("012345", "fa-AF")).toBe("۰۱۲ ۳۴۵");
  });

  it("ignores address casing and is separated by chain", () => {
    const chain = getChainId();
    expect(paymentCheckCode(chain, PAYEE.toLowerCase())).toBe(paymentCheckCode(chain, PAYEE));
    expect(paymentCheckCode(42220, PAYEE)).not.toBe(paymentCheckCode(31337, PAYEE));
  });
});
