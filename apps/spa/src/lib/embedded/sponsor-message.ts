/**
 * The words for a refused, ended or unconfirmed send, in the reader's language: send.ts runs outside
 * React, so the i18n provider hands them over whenever the language changes.
 */
const messages = {
  tankEmpty: "Your sarraf's balance for network fees is empty. Your money is safe.",
  unconfirmed: "We could not confirm whether this went through. Check how things stand before you send it again.",
  // Only for an operation that can never run any more.
  ended: "That did not work. Please try again.",
};

export function setSponsorMessages(next: Partial<typeof messages>): void {
  Object.assign(messages, next);
}

export function sponsorMessage(key: keyof typeof messages): string {
  return messages[key];
}
