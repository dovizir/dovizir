/**
 * Corridors the app offers, and the default one per UI locale. Afghan users
 * (Dari fa-AF, Pashto ps) default to the Afghani; everyone else to the rial.
 */
export const CORRIDORS = ["IRR", "AFN", "TRY"] as const;
export type Corridor = (typeof CORRIDORS)[number];

const AFGHAN_LOCALES = new Set(["fa-AF", "ps"]);

export function defaultFiat(locale: string): Corridor {
  return AFGHAN_LOCALES.has(locale) ? "AFN" : "IRR";
}
