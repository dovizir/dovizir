/**
 * Self-held backup keys, in the browser. The twelve words are generated here,
 * kept only in component state while on screen, and NEVER stored or sent: what
 * leaves the device is the derived address and its signatures.
 */
import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { createWalletClient, custom, serializeTypedData, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { buildBackupKeyTypedData, getChain, getChainId, BACKUP_KIND, type BackupKind } from "@dovizir/sdk";
import { toAsciiDigits } from "../ascii-digits";

export const newWords = () => generateMnemonic(wordlist, 128);

/** Lower-cased, single-spaced, stray direction marks removed. */
export const tidyWords = (raw: string) =>
  toAsciiDigits(raw)
    .replace(/[‌‎‏⁦-⁩]/g, "")
    .toLowerCase()
    .split(/[\s,،.0-9]+/)
    .filter(Boolean)
    .join(" ");

export const validWords = (words: string) => words.split(" ").length === 12 && validateMnemonic(words, wordlist);

/** BIP-39 seed, BIP-44 path m/44'/60'/0'/0/0: any standard wallet derives the same key. */
export const wordsAccount = (words: string) => mnemonicToAccount(words);

export const backupProofData = (account: Address, kind: BackupKind, module: Address) =>
  buildBackupKeyTypedData(account, kind, getChainId(), module);

export const wordsProof = (words: string, account: Address, module: Address): Promise<Hex> =>
  wordsAccount(words).signTypedData(backupProofData(account, BACKUP_KIND.words, module));

// ------------------------------------------------------------ hardware wallet

type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };

export const injectedWallet = (): Eip1193 | null =>
  typeof window === "undefined" ? null : ((window as unknown as { ethereum?: Eip1193 }).ethereum ?? null);

/**
 * The browser wallet fronting the hardware wallet, used directly (not through
 * wagmi, so the desk stays signed in with its passkey). A hardware wallet
 * cannot sign the raw hash of a user operation, so it never signs one: it signs
 * typed data (setup) and sends its own ordinary transaction (recovery).
 */
export async function connectHardware(): Promise<Address> {
  const eth = injectedWallet();
  if (!eth) throw new Error("no-wallet");
  const [address] = (await eth.request({ method: "eth_requestAccounts" })) as Address[];
  if (!address) throw new Error("no-wallet");
  return address;
}

export async function hardwareProof(key: Address, account: Address, module: Address): Promise<Hex> {
  const data = backupProofData(account, BACKUP_KIND.hardware, module);
  // Listed explicitly: without it viem serializes an EMPTY domain, and the
  // wallet would sign for no chain and no contract.
  const EIP712Domain = [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
  ];
  return (await injectedWallet()!.request({
    method: "eth_signTypedData_v4",
    params: [key, serializeTypedData({ ...data, types: { EIP712Domain, ...data.types } } as never)],
  })) as Hex;
}

export function hardwareClient(key: Address) {
  return createWalletClient({ account: key, chain: getChain(), transport: custom(injectedWallet()!) });
}
