/**
 * The words for a refused send, in the reader's language: send.ts runs outside
 * React, so the i18n provider hands them over whenever the language changes.
 */
const messages = {
  tankEmpty: "Your sarraf's balance for network fees is empty. Your money is safe.",
};

export function setSponsorMessages(next: Partial<typeof messages>): void {
  Object.assign(messages, next);
}

export function sponsorMessage(key: keyof typeof messages): string {
  return messages[key];
}
