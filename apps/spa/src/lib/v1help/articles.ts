/**
 * Help-center article index. The words live in the message files
 * (`v1help.desk.<id>` / `v1help.customer.<id>`: title, summary, body) so every
 * locale carries a real translation; this file only fixes the order and the
 * URLs. Keep the ids in sync with en.json (messages.test.ts checks parity).
 */
import { SHOP_CASH_IN } from "../cashin/flag";
import { SHOP_ESCROW } from "../shop/flag";

export type HelpAudience = "desk" | "customer";

/** Listed only when the shop cash-in flag is on. */
const cashInArticle = SHOP_CASH_IN ? (["shopCashIn"] as const) : ([] as const);

const shoppingArticle = SHOP_ESCROW ? (["shopping"] as const) : ([] as const);

export const DESK_ARTICLES = [
  "start",
  "backing",
  "invite",
  "counter",
  "remote",
  "rates",
  "kyc",
  "recovery",
  "fees",
  "security",
  "disappears",
  ...cashInArticle,
  ...shoppingArticle,
] as const;

export const CUSTOMER_ARTICLES = ["what", "join", "pay", "cash", "fees", "lostPhone", "safety", ...cashInArticle, ...shoppingArticle] as const;

export type DeskArticle = (typeof DESK_ARTICLES)[number];
export type CustomerArticle = (typeof CUSTOMER_ARTICLES)[number];

export function articlesFor(audience: HelpAudience): readonly string[] {
  return audience === "desk" ? DESK_ARTICLES : CUSTOMER_ARTICLES;
}

export function isArticle(audience: HelpAudience, id: string | undefined): boolean {
  return !!id && articlesFor(audience).includes(id);
}

/** Base path of a help center: the desk's lives inside the desk shell. */
export function helpBase(audience: HelpAudience): string {
  return audience === "desk" ? "/desk/help" : "/help";
}

export function helpHref(audience: HelpAudience, id?: string): string {
  return id ? `${helpBase(audience)}/${id}` : helpBase(audience);
}
