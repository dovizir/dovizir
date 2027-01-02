/**
 * The words for a refused, ended or unconfirmed send, in the reader's language: send.ts runs outside
 * React, so the i18n provider hands them over whenever the language changes.
 */
const messages = {
  tankEmpty: "Your sarraf's balance for network fees is empty. Your money is safe.",
  unconfirmed: "We could not confirm whether this went through. Check how things stand before you send it again.",
  // Only for an operation that can never run any more.
  ended: "That did not work. Please try again.",
  // The same thing was sent before and its end was not seen; it was not sent a second time.
  earlier: "What you sent before already went through, so nothing was sent now. To send it again, tap once more.",
};

export function setSponsorMessages(next: Partial<typeof messages>): void {
  Object.assign(messages, next);
}

/**
 * Whether an error says that the operation was handed over and nobody knows how
 * it ended (mined.ts). wagmi wraps what the connector throws, so its words may
 * be in `details` or further down.
 */
export const unconfirmed = (e: unknown): boolean => says(e, "unconfirmed");
/** Nothing was sent: an equal one from before had gone through. */
export const wentBefore = (e: unknown): boolean => says(e, "earlier");

function says(e: unknown, key: keyof typeof messages): boolean {
  for (let x = e as { message?: string; details?: string; cause?: unknown } | undefined, i = 0; x && typeof x === "object" && i < 6; x = x.cause as typeof x, i++)
    if (x.message?.includes(messages[key]) || x.details?.includes(messages[key])) return true;
  return false;
}

/** What to show for an error of a send: an unconfirmed one in its own words, never as a failure. */
export const plainError = (e: unknown): string => (unconfirmed(e) ? messages.unconfirmed : wentBefore(e) ? messages.earlier : (e as Error).message);

export function sponsorMessage(key: keyof typeof messages): string {
  return messages[key];
}
