import { isDevChain } from "@dovizir/sdk";
"use client";

import { createConnector } from "wagmi";
import {
  createPublicClient,
  createWalletClient,
  http,
  numberToHex,
  type Address,
  type EIP1193Provider,
  type Hex,
} from "viem";
import { getChain, getRpcUrl, readPaymasterCaps, sendSponsoredUserOperation, SponsorshipError, type PaymasterCaps } from "@dovizir/sdk";
import { parseAbi, parseAbiItem, encodeFunctionData } from "viem";
import { createBundlerClient } from "viem/account-abstraction";
import {
  getEmbeddedAccount,
  getJoinedSarraf,
  hasEmbeddedWallet,
  peekEmbeddedAddress,
} from "./account";
// @ts-expect-error — plain-JS config module, tested standalone (aa-config.test.mjs)
import { resolveAaConfig } from "./aa-config.mjs";
import { autoRecovererDecision, everSetRecoverer } from "../v1c/recovery-opt";
import { INDEXER_URL } from "../indexer";
// @ts-expect-error — plain-JS module, tested standalone (sponsor-check.test.mjs)
import { mayOptInRecovery } from "../onboarding/sponsor-check.mjs";
import {
  createCredential,
  getSmartAccount,
  peekCredential,
  supportsPasskeys,
} from "./passkey";

/**
 * Embedded-wallet wagmi connector. Exposes the locally-held key as an EIP-1193
 * provider so every downstream hook (useAccount / useWriteContract / …) works
 * unchanged — the exact seam wagmi.ts documented. Reads fall through to the RPC
 * transport; writes and signatures are performed locally by the viem account.
 *
 * AA-SEAM: replacing this connector with an ERC-4337 passkey smart-account
 * connector (WebAuthn owner + Pimlico paymaster) leaves the whole app untouched.
 */
function buildProvider(): EIP1193Provider {
  const chain = getChain();
  const rpc = getRpcUrl();
  const pub = createPublicClient({ chain, transport: http(rpc) });
  // Wallet client is built per-write from the CURRENT key. Building the provider
  // never touches key material — critical so wagmi's reconnect (which calls
  // getProvider + eth_accounts) does NOT create a wallet for first-time
  // visitors. Only eth_requestAccounts (explicit connect) creates one.
  // ---- ERC-4337 passkey path (AA-SEAM, now real) -----------------------
  // Active only when a bundler is configured AND the browser does WebAuthn.
  // Everything else falls through to the legacy embedded key, which is the
  // degradation rule: an unset bundler must not strand anyone.
  const aa = resolveAaConfig({
    NEXT_PUBLIC_BUNDLER_URL: process.env.NEXT_PUBLIC_BUNDLER_URL,
    NEXT_PUBLIC_PAYMASTER_URL: process.env.NEXT_PUBLIC_PAYMASTER_URL,
  }) as { enabled: boolean; bundlerUrls: string[]; paymasterUrl?: string };
  const aaActive = () => aa.enabled && supportsPasskeys();
  /**
   * The pre-v1 embedded wallet keeps a RAW private key in localStorage. That is
   * acceptable on a throwaway dev chain only: on a real chain (Celo, Celo
   * Sepolia) a browser without passkeys, or a build without a bundler, must be
   * refused, never silently given a hot key holding real money.
   */
  const legacyAccount = () => {
    if (!isDevChain()) throw new Error("passkeys-required");
    return getEmbeddedAccount();
  };

  /** Smart account memo, rebuilt only when the credential changes. */
  let aaAccount: Awaited<ReturnType<typeof getSmartAccount>> | null = null;
  let aaFor: string | null = null;
  async function smartAccount() {
    const cred = peekCredential();
    if (!cred) return null;
    if (!aaAccount || aaFor !== cred.id) {
      aaAccount = await getSmartAccount(cred);
      aaFor = cred.id;
    }
    return aaAccount;
  }
  const bundler = () =>
    createBundlerClient({
      client: pub,
      // First endpoint of the fallback list; rotation on failure arrives with
      // the multi-endpoint transport.
      transport: http(aa.bundlerUrls[0]),
      paymaster: aa.paymasterUrl ? true : undefined,
    });

  // v1: DovizirPaymaster — an on-chain policy, no signing service. When set,
  // every write is a SPONSORED UserOperation (see @dovizir/sdk sponsor.ts).
  const paymaster = (process.env.NEXT_PUBLIC_PAYMASTER_ADDRESS || undefined) as Address | undefined;
  const recovery = (process.env.NEXT_PUBLIC_RECOVERY_MODULE_ADDRESS || undefined) as Address | undefined;
  const members = (process.env.NEXT_PUBLIC_MEMBER_REGISTRY_ADDRESS || undefined) as Address | undefined;
  const plainBundler = (account: NonNullable<typeof aaAccount>) =>
    createBundlerClient({ account, client: pub, transport: http(aa.bundlerUrls[0]) });
  /** The deployed paymaster's caps (immutables; chain-specific), read once. */
  let capsP: Promise<PaymasterCaps> | undefined;
  const caps = () => (capsP ??= readPaymasterCaps(pub, paymaster!).catch((e) => { capsP = undefined; throw e; }));
  /** The chain's fees (2x base + a small tip); sponsor.ts clamps them to the caps. */
  const fees = async () => {
    const block = await pub.getBlock();
    const tip = 1_000_000n; // 0.001 gwei
    return { maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + tip, maxPriorityFeePerGas: tip };
  };
  const recovererSet = new Set<string>();
  /**
   * Recovery needs the account's own opt-in (RecoveryModule.setRecoverer).
   * Batched into the first write once the desk has approved the member — but
   * ONLY for the sarraf the user chose by its invite link: a sarraf that added
   * the account unasked must never be auto-chosen (review F4).
   */
  async function recovererCall(account: Address) {
    if (!recovery || !members || recovererSet.has(account)) return null;
    const chosen = getJoinedSarraf();
    if (!chosen) return null;
    const [sponsor, current] = await Promise.all([
      pub.readContract({ address: members, abi: parseAbi(["function sarrafOf(address) view returns (address)"]), functionName: "sarrafOf", args: [account] }),
      pub.readContract({ address: recovery, abi: parseAbi(["function recovererOf(address) view returns (address)"]), functionName: "recovererOf", args: [account] }),
    ]);
    // ...and only for an account that never set or cleared a recoverer (chain
    // events, so an opt-out made on any device sticks).
    const d = await autoRecovererDecision({
      chosen,
      sponsor,
      current,
      history: () =>
        everSetRecoverer({
          module: recovery,
          indexed: async () => {
            const res = await fetch(`${INDEXER_URL}/recovery/history/${account}`, { signal: AbortSignal.timeout(5000) });
            if (!res.ok) throw new Error(`indexer ${res.status}`);
            return res.json();
          },
          head: () => pub.getBlockNumber({ cacheTime: 0 }),
          logs: async (fromBlock, toBlock) =>
            (await pub.getLogs({
              address: recovery,
              event: parseAbiItem("event RecovererSet(address indexed account, address indexed sarraf)"),
              args: { account },
              fromBlock,
              toBlock,
            })).length,
        }),
    });
    if (d === "done") { recovererSet.add(account); return null; }
    if (d === "skip") return null;
    // A different sarraf that added the account first is never opted in; the
    // app warns instead (components/v1leave-sponsor-warning.tsx).
    if (!mayOptInRecovery({ sponsor, invited: chosen })) return null;
    return { to: recovery, data: encodeFunctionData({ abi: parseAbi(["function setRecoverer(address)"]), args: [chosen] }), value: 0n };
  }

  /**
   * After a confirmed op, wait (bounded) until OUR RPC also sees the account
   * deployed. Public RPCs (Celo's forno) load-balance over replicas that can lag
   * a block: the next op would otherwise be built with initCode again and fail
   * AA10 "sender already constructed". viem caches isDeployed once true.
   */
  async function settled(acct: { isDeployed: () => Promise<boolean> }, block: bigint) {
    const nap = () => new Promise((r) => setTimeout(r, 500));
    for (let i = 0; i < 30 && !(await acct.isDeployed()); i++) await nap();
    // …and one block past the op, so reads (allowances, balances) and the
    // bundler's simulation of a follow-up op see its effects.
    for (let i = 0; i < 30 && (await pub.getBlockNumber({ cacheTime: 0 })) <= block; i++) await nap();
  }

  const walletFor = () =>
    createWalletClient({ account: legacyAccount(), chain, transport: http(rpc) });

  const provider = {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      switch (method) {
        case "eth_accounts": {
          if (aaActive() && peekCredential()) {
            const acct = await smartAccount();
            if (acct) return [acct.address];
          }
          const addr = isDevChain() ? peekEmbeddedAddress() : null;
          return addr ? [addr] : [];
        }
        case "eth_requestAccounts": {
          if (aaActive()) {
            // Explicit connect: the platform passkey prompt (Face ID /
            // fingerprint / PIN). The same credential always derives the same
            // account, so this is also sign-in on a returning device.
            if (!peekCredential()) await createCredential();
            const acct = await smartAccount();
            if (acct) return [acct.address];
          }
          // Legacy embedded wallet — no bundler configured or no WebAuthn.
          return [legacyAccount().address];
        }
        case "eth_chainId":
          return numberToHex(chain.id);
        case "personal_sign": {
          const [message] = params as [Hex, Address];
          const acct = aaActive() ? await smartAccount() : null;
          if (acct) return acct.signMessage({ message: { raw: message } });
          return legacyAccount().signMessage({ message: { raw: message } });
        }
        case "eth_signTypedData_v4": {
          const [, json] = params as [Address, string];
          const acct = aaActive() ? await smartAccount() : null;
          if (acct) return acct.signTypedData(JSON.parse(json));
          return legacyAccount().signTypedData(JSON.parse(json));
        }
        case "eth_sendTransaction": {
          const [tx] = params as [
            { to?: Address; data?: Hex; value?: Hex; gas?: Hex },
          ];
          const acct = aaActive() ? await smartAccount() : null;
          if (acct) {
            // The 4337 path: a UserOperation through the bundler, sponsored
            // when a paymaster is configured. The tx hash handed back is the
            // REAL settlement hash, so receipt-watching code works unchanged.
            const call = { to: tx.to as Address, data: tx.data ?? ("0x" as Hex), value: tx.value ? BigInt(tx.value) : 0n };
            if (paymaster) {
              const b = plainBundler(acct);
              // A call to the RecoveryModule goes out alone. The veto is
              // sponsored only as a single execute(recoveryModule, 0,
              // cancel(self)), and the member's own setRecoverer is never
              // combined with the automatic one.
              const isRecoveryCall = !!recovery && call.to.toLowerCase() === recovery.toLowerCase();
              const opt = isRecoveryCall ? null : await recovererCall(acct.address);
              const calls = opt ? [opt, call] : [call];
              let hash: Hex;
              try {
                hash = await sendSponsoredUserOperation({ bundler: b, account: acct, calls, paymaster, fees, caps: await caps() });
              } catch (e) {
                // Not sponsorable (e.g. a sarraf topping up backing before it
                // is certified): self-pay ONLY if the account holds ETH;
                // otherwise surface the paymaster's reason.
                const refused = e instanceof SponsorshipError || /AA3\d|Paymaster:/.test(String((e as Error)?.message ?? e));
                if (!refused || (await pub.getBalance({ address: acct.address })) === 0n) throw e;
                hash = await b.sendUserOperation({ account: acct, calls, ...(await fees()) });
              }
              const receipt = await b.waitForUserOperationReceipt({ hash });
              if (opt) recovererSet.add(acct.address);
              await settled(acct, receipt.receipt.blockNumber);
              return receipt.receipt.transactionHash;
            }
            const b = bundler();
            const hash = await b.sendUserOperation({ account: acct, calls: [call] });
            const receipt = await b.waitForUserOperationReceipt({ hash });
            await settled(acct, receipt.receipt.blockNumber);
            return receipt.receipt.transactionHash;
          }
          return walletFor().sendTransaction({
            to: tx.to,
            data: tx.data,
            value: tx.value ? BigInt(tx.value) : undefined,
            gas: tx.gas ? BigInt(tx.gas) : undefined,
          });
        }
        default:
          // eth_call, eth_estimateGas, eth_getTransactionCount, receipts, …
          return pub.request({ method: method as never, params: params as never });
      }
    },
    on: () => {},
    removeListener: () => {},
  };
  return provider as unknown as EIP1193Provider;
}

export function embeddedWallet() {
  let provider: EIP1193Provider | undefined;

  return createConnector((config) => ({
    id: "dovizir-embedded",
    name: "Dovizir wallet",
    type: "embedded" as const,

    async connect() {
      const p = (await this.getProvider()) as EIP1193Provider;
      const accounts = (await p.request({
        method: "eth_requestAccounts",
      })) as readonly Address[];
      config.emitter.emit("connect", { accounts, chainId: getChain().id });
      return { accounts, chainId: getChain().id };
    },

    async disconnect() {
      config.emitter.emit("disconnect");
    },

    async getAccounts() {
      const p = (await this.getProvider()) as EIP1193Provider;
      return (await p.request({ method: "eth_accounts" })) as readonly Address[];
    },

    async getChainId() {
      return getChain().id;
    },

    async getProvider() {
      if (!provider) provider = buildProvider();
      return provider;
    },

    // Auto-connect only if a wallet already exists — first-time visitors go
    // through the "Create your wallet" onboarding instead of a silent create.
    async isAuthorized() {
      // A stored passkey credential counts: a returning device reconnects to
      // the same derived account without a fresh ceremony.
      return hasEmbeddedWallet() || peekCredential() !== null;
    },

    onAccountsChanged() {},
    onChainChanged() {},
    onDisconnect() {
      config.emitter.emit("disconnect");
    },
  }));
}
