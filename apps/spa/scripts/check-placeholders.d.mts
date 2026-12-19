export const MESSAGES_DIR: string;
export function icuSignature(message: string): { args: string[]; problems: string[] };
export function loadLocale(locale: string, dir?: string): Map<string, unknown>;
export function placeholderMismatches(
  en: Map<string, unknown>,
  msgs: Map<string, unknown>,
): { key: string; problem: string }[];
export function allLocales(dir?: string): string[];
