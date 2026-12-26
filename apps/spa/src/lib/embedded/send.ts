/**
 * The one way a smart account sends: a UserOperation through the bundler,
 * sponsored by DovizirPaymaster when it accepts, else self-paid if the account
 * holds gas. Used by the wagmi connector (one call) and by account recovery
 * (atomic batches, and accounts signed by a recovery key).
 */
import { createPublicClient, http, parseAbi, toFunctionSelector, type Address, type Hex } from "viem";
import { createBundlerClient, type SmartAccount } from "viem/account-abstraction";
import { getChain, getRpcUrl, readPaymasterCaps, sendSponsoredUserOperation, SponsorshipError, type PaymasterCaps } from "@dovizir/sdk";
// @ts-expect-error — plain-JS config module, tested standalone (aa-config.test.mjs)
import { resolveAaConfig } from "./aa-config.mjs";
import { getSmartAccount, peekCredential } from "./passkey";

export type Call = { to: Address; data?: Hex; value?: bigint };

export function aaConfig() {
  return resolveAaConfig({
    NEXT_PUBLIC_BUNDLER_URL: process.env.NEXT_PUBLIC_BUNDLER_URL,
    NEXT_PUBLIC_PAYMASTER_URL: process.env.NEXT_PUBLIC_PAYMASTER_URL,
  }) as { enabled: boolean; bundlerUrls: string[]; paymasterUrl?: string };
}

const client = () => createPublicClient({ chain: getChain(), transport: http(getRpcUrl()) });

/** The deployed paymaster's caps (immutables; chain-specific), read once. */
let capsP: Promise<PaymasterCaps> | undefined;

/** CourierRelay.relay((address,address,uint256,uint256,uint256,uint256,bytes32),bytes). */
const RELAY_SELECTOR = toFunctionSelector(
  "relay((address,address,uint256,uint256,uint256,uint256,bytes32),bytes)",
).toLowerCase();

/** A single courier relay gets the paymaster's COURIER_CALL_GAS in place of
 *  maxCallGasLimit (a P-256-verified note needs ~0.45M; see DovizirPaymaster). */
let courierGasP: Promise<bigint | undefined> | undefined;
async function capsFor(pub: ReturnType<typeof client>, paymaster: Address, calls: Call[], caps: PaymasterCaps) {
  const courier = (process.env.NEXT_PUBLIC_COURIER_RELAY_ADDRESS || undefined) as Address | undefined;
  const call = calls[0];
  const isRelay =
    !!courier && calls.length === 1 && call!.to.toLowerCase() === courier.toLowerCase() &&
    (call!.data ?? "0x").slice(0, 10).toLowerCase() === RELAY_SELECTOR;
  if (!isRelay) return caps;
  courierGasP ??= pub
    .readContract({ address: paymaster, abi: parseAbi(["function COURIER_CALL_GAS() view returns (uint256)"]), functionName: "COURIER_CALL_GAS" })
    .catch(() => undefined) as Promise<bigint | undefined>;
  const gas = await courierGasP;
  return gas ? { ...caps, maxCallGasLimit: gas } : caps;
}

/** Sends `calls` as ONE operation and returns the settlement transaction hash. */
export async function sendFromAccount(account: SmartAccount, calls: Call[]): Promise<Hex> {
  const aa = aaConfig();
  const pub = client();
  // v1: DovizirPaymaster — an on-chain policy, no signing service.
  const paymaster = (process.env.NEXT_PUBLIC_PAYMASTER_ADDRESS || undefined) as Address | undefined;
  /** The chain's fees (2x base + a small tip); sponsor.ts clamps them to the caps. */
  const fees = async () => {
    const block = await pub.getBlock();
    const tip = 1_000_000n; // 0.001 gwei
    return { maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + tip, maxPriorityFeePerGas: tip };
  };
  // First endpoint of the fallback list; rotation on failure arrives with
  // the multi-endpoint transport.
  const transport = http(aa.bundlerUrls[0]);
  const b = paymaster
    ? createBundlerClient({ account, client: pub, transport })
    : createBundlerClient({ client: pub, transport, paymaster: aa.paymasterUrl ? true : undefined });
  let hash: Hex;
  if (paymaster) {
    try {
      capsP ??= readPaymasterCaps(pub, paymaster).catch((e) => { capsP = undefined; throw e; });
      hash = await sendSponsoredUserOperation({ bundler: b, account, calls, paymaster, fees, caps: await capsFor(pub, paymaster, calls, await capsP) });
    } catch (e) {
      // Not sponsorable (e.g. a sarraf topping up backing before it is
      // certified): self-pay ONLY if the account holds ETH; otherwise surface
      // the paymaster's reason.
      const refused = e instanceof SponsorshipError || /AA3\d|Paymaster:/.test(String((e as Error)?.message ?? e));
      if (!refused || (await pub.getBalance({ address: account.address })) === 0n) throw e;
      hash = await b.sendUserOperation({ account, calls, ...(await fees()) });
    }
  } else hash = await b.sendUserOperation({ account, calls });
  const receipt = await b.waitForUserOperationReceipt({ hash });
  if (!receipt.success) throw new Error("operation reverted");
  /*
   * Wait (bounded) until OUR RPC also sees the account deployed. Public RPCs
   * (Celo's forno) load-balance over replicas that can lag a block: the next op
   * would otherwise be built with initCode again and fail AA10 "sender already
   * constructed". viem caches isDeployed once true. Then one block past the op,
   * so reads (allowances, balances) and the next simulation see its effects.
   */
  const nap = () => new Promise((r) => setTimeout(r, 500));
  for (let i = 0; i < 30 && !(await account.isDeployed()); i++) await nap();
  for (let i = 0; i < 30 && (await pub.getBlockNumber({ cacheTime: 0 })) <= receipt.receipt.blockNumber; i++) await nap();
  return receipt.receipt.transactionHash;
}

/** This device's own smart account sends an atomic batch. */
export async function sendBatch(calls: Call[]): Promise<Hex> {
  const cred = peekCredential();
  if (!cred || !aaConfig().enabled) throw new Error("passkeys-required");
  return sendFromAccount((await getSmartAccount(cred)) as unknown as SmartAccount, calls);
}
