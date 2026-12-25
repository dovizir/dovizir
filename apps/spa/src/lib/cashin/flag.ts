/**
 * Shop cash-in is off unless the build sets NEXT_PUBLIC_FEATURE_SHOP_CASH_IN=1
 * (docs/design/shop-cash-in.md). Off: no route, link, nav item or help article.
 */
export const SHOP_CASH_IN = process.env.NEXT_PUBLIC_FEATURE_SHOP_CASH_IN === "1";
