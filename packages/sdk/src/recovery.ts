/**
 * Account recovery, shared by the app and the indexer: the RecoveryModule ABI,
 * the two EIP-712 messages, and the one spelling of a phone number / email.
 */
import { keccak256, parseAbi, toBytes, type Address } from "viem";
import { deploymentDomain } from "./domain";

export const recoveryModuleAbi = parseAbi([
  // sarraf recovery
  "function setRecoverer(address sarraf)",
  "function recovererOf(address account) view returns (address)",
  "function initiate(address account, bytes32 x, bytes32 y)",
  "function execute(address account) returns (bool done)",
  "function requestOf(address account) view returns ((bytes32 x, bytes32 y, uint64 readyAt, address initiatedBy, uint64 cursor, bool started))",
  // Dovizir recovery
  "function maintainer() view returns (address)",
  "function dovizirRecoverer() view returns (address)",
  "function setDovizirRecoverer(address recoverer)",
  "function setDovizirRecovery(bool on)",
  "function dovizirRecoveryOf(address account) view returns (bool)",
  "function initiateDovizir(address account, bytes32 x, bytes32 y)",
  "function executeDovizir(address account) returns (bool done)",
  "function dovizirRequestOf(address account) view returns ((bytes32 x, bytes32 y, uint64 readyAt, address initiatedBy, uint64 cursor, bool started))",
  // both
  "function cancel(address account)",
  // self-held backup keys
  "function backupKeyOf(address account, uint8 kind) view returns (address)",
  "function setBackupKey(uint8 kind, address key, bytes proof)",
  "function hasRecoveryWords(address account) view returns (bool)",
  "event BackupKeySet(address indexed account, uint8 kind, address indexed key)",
]);

/** An account without recovery words holds strictly less than this (IouToken). */
export const NO_WORDS_LIMIT = 1_000_000_000n; // 1,000 hawala, 6 decimals

/** IouToken's side of the no-words limit. */
export const holdingAbi = parseAbi([
  "function canReceive(address to, uint256 amount) view returns (bool)",
  "function totalBalanceOf(address account) view returns (uint256)",
]);

/** RecoveryModule.backupKeyOf kinds. */
export const BACKUP_KIND = { words: 1, hardware: 2 } as const;
export type BackupKind = (typeof BACKUP_KIND)[keyof typeof BACKUP_KIND];

/** What a backup key signs: "I back up this account". Verified on chain. */
export function buildBackupKeyTypedData(account: Address, kind: BackupKind, chainId: number, module: Address) {
  return {
    domain: { name: "Dovizir Recovery", version: "1", chainId, verifyingContract: module },
    types: {
      BackupKey: [
        { name: "account", type: "address" },
        { name: "kind", type: "uint8" },
      ],
    },
    primaryType: "BackupKey" as const,
    message: { account, kind },
  };
}

/** How old a signed contacts change may be. */
export const RECOVERY_CONTACTS_TTL_SECONDS = 600;

export interface RecoveryContacts {
  account: Address;
  action: "set" | "remove";
  /** contactsDigest(phone, email); zero for "remove". */
  contacts: `0x${string}`;
  issuedAt: bigint;
}

/** The account's own signature over a contacts change: a read session is not enough. */
export function buildRecoveryContactsTypedData(c: RecoveryContacts, chainId: number, guard: Address) {
  return {
    domain: deploymentDomain("Dovizir Recovery Contacts", "1", chainId, guard),
    types: {
      RecoveryContacts: [
        { name: "account", type: "address" },
        { name: "action", type: "string" },
        { name: "contacts", type: "bytes32" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "RecoveryContacts" as const,
    message: c,
  };
}

const asciiDigits = (s: string) =>
  s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

/** An international phone number as "+<digits>", or null. */
export function normalizePhone(raw: string): string | null {
  let s = asciiDigits(raw).replace(/[\s\-().‎‏⁦-⁩]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  return /^\+[1-9]\d{6,14}$/.test(s) ? s : null;
}

export function normalizeEmail(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  return s.length <= 200 && /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(s) ? s : null;
}

/** Both arguments already normalized. */
export function contactsDigest(phone: string, email: string): `0x${string}` {
  return keccak256(toBytes(`${phone}\n${email}`));
}
