import { arbitrum, arbitrumSepolia, base, baseSepolia, celo, celoSepolia, foundry } from "viem/chains";
import type { Chain } from "viem";

/**
 * The target chain is CONFIG, not code. One build targets the qa anvil, a
 * public testnet, or production by env alone:
 *   NEXT_PUBLIC_CHAIN_ID   42220 (Celo — production) | 11142220 (Celo Sepolia, default) |
 *                          31337 (qa/dev anvil) | 8453 / 84532 / 42161 / 421614 (still accepted)
 *   NEXT_PUBLIC_RPC_URL    the RPC (relative `/_rpc` allowed behind a proxy)
 *   NEXT_PUBLIC_DEV_CHAIN  "1" = a throwaway anvil (unlocks dev-key demos)
 *
 * The qa anvil runs as 31337 — its OWN id, so its deployments/<id>.json can
 * never be mistaken for (or overwrite) a public chain's.
 */
/** The default when nothing is configured: Celo's testnet (production is Celo, 42220). */
export const DEFAULT_CHAIN_ID = celoSepolia.id; // 11142220
/** @deprecated kept for imports; Dovizir runs on Celo. */
export const BASE_SEPOLIA_CHAIN_ID = 84532;

/** Public RPC; override with NEXT_PUBLIC_RPC_URL for a dedicated endpoint. */
export const DEFAULT_RPC_URL = celoSepolia.rpcUrls.default.http[0];

const CHAINS: Record<number, Chain> = {
  [baseSepolia.id]: baseSepolia,
  [base.id]: base,
  [arbitrumSepolia.id]: arbitrumSepolia,
  [arbitrum.id]: arbitrum,
  [celoSepolia.id]: celoSepolia,
  [celo.id]: celo,
  [foundry.id]: foundry,
};

/** Always a throwaway chain. */
const DEV_CHAINS = new Set<number>([foundry.id]);

/** Mainnets: never treated as a dev chain, whatever the flag says. */
const MAINNETS = new Set<number>([base.id, arbitrum.id, celo.id]);

export const SUPPORTED_CHAIN_IDS: readonly number[] = Object.keys(CHAINS).map(Number);

export function getRpcUrl(): string {
  return process.env.NEXT_PUBLIC_RPC_URL ?? DEFAULT_RPC_URL;
}

export function getChainId(): number {
  const raw = process.env.NEXT_PUBLIC_CHAIN_ID;
  return raw ? Number(raw) : DEFAULT_CHAIN_ID;
}

/** The configured chain, with the configured RPC as its default transport. */
export function getChain(): Chain {
  const id = getChainId();
  const known = CHAINS[id];
  if (!known) {
    throw new Error(
      `Unsupported chain id ${id} (NEXT_PUBLIC_CHAIN_ID); supported: ${SUPPORTED_CHAIN_IDS.join(", ")}`,
    );
  }
  const rpc = process.env.NEXT_PUBLIC_RPC_URL;
  return rpc ? { ...known, rpcUrls: { ...known.rpcUrls, default: { http: [rpc] } } } : known;
}

/**
 * A throwaway dev chain (anvil): the explicit flag, or a localhost RPC. Gates
 * demos that sign with PUBLIC anvil keys, so a mainnet id always says no.
 */
export function isDevChain(): boolean {
  if (MAINNETS.has(getChainId())) return false;
  if (DEV_CHAINS.has(getChainId())) return true;
  if (process.env.NEXT_PUBLIC_DEV_CHAIN === "1") return true;
  const url = getRpcUrl();
  return url.includes("127.0.0.1") || url.includes("localhost");
}
