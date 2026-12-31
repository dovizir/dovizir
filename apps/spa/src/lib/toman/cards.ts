/**
 * The customer's saved bank cards: ONLY on this phone, never on the server.
 * A deal carries the one card chosen for it (POST /toman/sales); nothing else
 * leaves the device.
 *
 * At rest: AES-GCM under a NON-EXTRACTABLE WebCrypto key kept in IndexedDB,
 * ciphertext in localStorage. Script on the page can still use the key while
 * it runs (no browser storage stops that), but a copied localStorage or a
 * backup of it holds no readable card number.
 */
import { useCallback, useEffect, useState } from "react";
import { openDB } from "idb";
import { useTranslations } from "next-intl";

export interface SavedCard {
  id: string;
  /** 16 digits (کارت به کارت). */
  card?: string;
  /** IR + 24 digits (پل). */
  sheba?: string;
  /** The name on the card, as the customer gave it. */
  holder: string;
  nickname: string;
}

const DB = "dovizir-toman";
const STORE = "keys";
const KEY_ID = "cards-v1";
const blobKey = (account: string) => `dovizir.toman.cards.${account.toLowerCase()}`;

async function cardKey(): Promise<CryptoKey> {
  const db = await openDB(DB, 1, { upgrade: (d) => void d.createObjectStore(STORE) });
  let key = (await db.get(STORE, KEY_ID)) as CryptoKey | undefined;
  if (!key) {
    key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await db.put(STORE, key, KEY_ID);
  }
  return key;
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function loadCards(account: string): Promise<SavedCard[]> {
  const raw = localStorage.getItem(blobKey(account));
  if (!raw) return [];
  try {
    const all = unb64(raw);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12), additionalData: new TextEncoder().encode(blobKey(account)) }, await cardKey(), all.subarray(12));
    return JSON.parse(new TextDecoder().decode(plain)) as SavedCard[];
  } catch {
    return []; // key lost (site data cleared): the cards are gone, as they should be
  }
}

export async function saveCards(account: string, cards: SavedCard[]): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(blobKey(account)) }, await cardKey(), new TextEncoder().encode(JSON.stringify(cards))),
  );
  const all = new Uint8Array(12 + ct.length);
  all.set(iv);
  all.set(ct, 12);
  localStorage.setItem(blobKey(account), b64(all));
}

export function useSavedCards(account: string | undefined) {
  const [cards, setCards] = useState<SavedCard[] | null>(null);
  useEffect(() => {
    if (!account) return;
    let alive = true;
    void loadCards(account).then((c) => alive && setCards(c));
    return () => {
      alive = false;
    };
  }, [account]);
  const save = useCallback(
    async (next: SavedCard[]) => {
      if (!account) return;
      await saveCards(account, next);
      setCards(next);
    },
    [account],
  );
  return { cards, save };
}

export function luhnOk(card: string): boolean {
  if (!/^\d{16}$/.test(card)) return false;
  let sum = 0;
  for (let i = 0; i < 16; i++) {
    let d = Number(card[15 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function shebaOk(sheba: string): boolean {
  if (!/^IR\d{24}$/.test(sheba)) return false;
  const moved = sheba.slice(4) + "1827" + sheba.slice(2, 4); // I=18, R=27
  // ISO 13616 mod-97 over the whole number (BigInt: 30 digits).
  return BigInt(moved) % 97n === 1n;
}

/** Iranian banks: code (what a representative's account is registered with), names, card prefixes. */
export const BANKS: { code: string; fa: string; en: string; bins: string[] }[] = [
  { code: "melli", fa: "ملی", en: "Melli", bins: ["603799"] },
  { code: "sepah", fa: "سپه", en: "Sepah", bins: ["589210"] },
  { code: "mellat", fa: "ملت", en: "Mellat", bins: ["610433", "991975"] },
  { code: "saderat", fa: "صادرات", en: "Saderat", bins: ["603769"] },
  { code: "tejarat", fa: "تجارت", en: "Tejarat", bins: ["627353", "585983"] },
  { code: "keshavarzi", fa: "کشاورزی", en: "Keshavarzi", bins: ["603770", "639217"] },
  { code: "maskan", fa: "مسکن", en: "Maskan", bins: ["628023"] },
  { code: "refah", fa: "رفاه", en: "Refah", bins: ["589463"] },
  { code: "post", fa: "پست بانک", en: "Post Bank", bins: ["627760"] },
  { code: "parsian", fa: "پارسیان", en: "Parsian", bins: ["622106", "639194", "627884"] },
  { code: "pasargad", fa: "پاسارگاد", en: "Pasargad", bins: ["502229", "639347"] },
  { code: "saman", fa: "سامان", en: "Saman", bins: ["621986"] },
  { code: "eghtesad-novin", fa: "اقتصاد نوین", en: "Eghtesad Novin", bins: ["627412"] },
  { code: "sina", fa: "سینا", en: "Sina", bins: ["639346"] },
  { code: "karafarin", fa: "کارآفرین", en: "Karafarin", bins: ["627488", "502910"] },
  { code: "shahr", fa: "شهر", en: "Shahr", bins: ["502806", "504706"] },
  { code: "dey", fa: "دی", en: "Dey", bins: ["502938"] },
  { code: "ayandeh", fa: "آینده", en: "Ayandeh", bins: ["636214"] },
  { code: "sarmayeh", fa: "سرمایه", en: "Sarmayeh", bins: ["639607"] },
  { code: "resalat", fa: "رسالت", en: "Resalat", bins: ["504172"] },
  { code: "mehr-iran", fa: "مهر ایران", en: "Mehr Iran", bins: ["606373"] },
  { code: "tosee-saderat", fa: "توسعه صادرات", en: "Tosee Saderat", bins: ["627648", "207177"] },
  { code: "tosee-taavon", fa: "توسعه تعاون", en: "Tosee Taavon", bins: ["502908"] },
  { code: "sanat-madan", fa: "صنعت و معدن", en: "Sanat va Madan", bins: ["627961"] },
  { code: "gardeshgari", fa: "گردشگری", en: "Gardeshgari", bins: ["505416"] },
  { code: "iran-zamin", fa: "ایران زمین", en: "Iran Zamin", bins: ["505785"] },
  { code: "khavarmianeh", fa: "خاورمیانه", en: "Khavarmianeh", bins: ["585947"] },
  { code: "ghavamin", fa: "قوامین", en: "Ghavamin", bins: ["639599"] },
];

/**
 * A bank's name in the app's language (messages: toman.banks.<code>), never a
 * hard-coded script: every locale carries its own. Unknown code: "" (the
 * caller shows nothing rather than a raw code).
 */
export function useBankName(): (code: string | null | undefined) => string {
  const t = useTranslations("toman.banks");
  return (code) => (code && BANKS.some((b) => b.code === code) ? t(code as "melli") : "");
}

/**
 * A saved card's title: its nickname, unless the nickname is only the bank's
 * name (in any script: "Melli", "ملی", "بانک ملی"), which the line shows
 * anyway in the app's language; then the cardholder's name.
 */
export function cardTitle(c: Pick<SavedCard, "card" | "nickname" | "holder">): string {
  const nick = c.nickname.trim();
  if (!nick) return c.holder;
  const b = c.card ? BANKS.find((x) => x.code === bankOfCard(c.card!)) : undefined;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/^(bank|بانک|بنك)\s+/, "").replace(/\s+(bank|بانک|bankası)$/, "").trim();
  if (b && [b.en, b.fa, b.code].some((n) => norm(n) === norm(nick))) return c.holder;
  return nick;
}

export const bankOfCard = (card: string) => BANKS.find((b) => b.bins.some((p) => card.startsWith(p)))?.code ?? null;

/** "6037 9912 3456 7893", always left to right. */
export const groupCard = (card: string) => card.replace(/(\d{4})(?=\d)/g, "$1 ");
