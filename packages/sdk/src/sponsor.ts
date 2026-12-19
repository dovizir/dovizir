/**
 * Sponsored UserOperations for DovizirPaymaster (ERC-4337 EntryPoint v0.6).
 *
 * The paymaster's policy is on-chain and it has hard caps on every gas and fee
 * field (see DovizirPaymaster.sol). A bundler's gas ESTIMATION simulates with
 * very high limits, which the paymaster rightly refuses — so the estimate is
 * taken WITHOUT the paymaster (the bundler overrides the zero-ETH sender's
 * balance for simulation), then the paymaster's own validation overhead is
 * added, everything is clamped to the caps, and only then is the op signed.
 * No paymaster signing service exists: paymasterAndData is just its address.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Address, Hex } from "viem";

/** The DovizirPaymaster deployment's immutables. Read them from the chain with
 *  readPaymasterCaps() — they differ per chain (DeployV1: Base vs Celo). */
export interface PaymasterCaps {
  maxPreVerificationGas: bigint;
  maxVerificationGasLimit: bigint;
  maxCallGasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Bound on the v0.6 prefund (call + 3*verification + PVG) * maxFeePerGas. */
  maxCostPerOp?: bigint;
}

const CAP_FIELDS = [
  "maxPreVerificationGas",
  "maxVerificationGasLimit",
  "maxCallGasLimit",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "maxCostPerOp",
] as const;

/** Read the deployed paymaster's caps (public immutables), so the app can never
 *  drift from what is on-chain. `client` is a viem PublicClient. */
export async function readPaymasterCaps(client: any, paymaster: Address): Promise<PaymasterCaps> {
  const values = await Promise.all(
    CAP_FIELDS.map((name) =>
      client.readContract({
        address: paymaster,
        abi: [{ type: "function", name, stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }],
        functionName: name,
      }) as Promise<bigint>,
    ),
  );
  return Object.fromEntries(CAP_FIELDS.map((k, i) => [k, values[i]])) as unknown as PaymasterCaps;
}

export const DEFAULT_PAYMASTER_CAPS: PaymasterCaps = {
  maxPreVerificationGas: 400_000n,
  maxVerificationGasLimit: 1_500_000n,
  maxCallGasLimit: 1_000_000n,
  maxFeePerGas: 500_000_000n, // 0.5 gwei
  maxPriorityFeePerGas: 10_000_000n, // 0.01 gwei
};

/** Paymaster validation (membership + quota reads, cold) on top of the account's own. */
export const PAYMASTER_VALIDATION_OVERHEAD = 90_000n;

export interface GasEstimate {
  preVerificationGas: bigint;
  verificationGasLimit: bigint;
  callGasLimit: bigint;
}

export class SponsorshipError extends Error {}

/**
 * Pure: turn an unsponsored estimate + fees into sponsored fields within caps.
 * Throws SponsorshipError when the op cannot fit (the caller can then fall
 * back to self-paid gas or split the batch) — never silently under-provisions.
 */
export function sponsoredGasFields(
  est: GasEstimate,
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
  paymaster: Address,
  caps: PaymasterCaps = DEFAULT_PAYMASTER_CAPS,
) {
  const pad = (g: bigint) => (g * 115n) / 100n; // 15% headroom on the estimate
  const preVerificationGas = pad(est.preVerificationGas);
  const verificationGasLimit = pad(est.verificationGasLimit) + PAYMASTER_VALIDATION_OVERHEAD;
  const callGasLimit = pad(est.callGasLimit);
  const tip = fees.maxPriorityFeePerGas < caps.maxPriorityFeePerGas ? fees.maxPriorityFeePerGas : caps.maxPriorityFeePerGas;
  let maxFeePerGas = fees.maxFeePerGas < caps.maxFeePerGas ? fees.maxFeePerGas : caps.maxFeePerGas;
  if (caps.maxCostPerOp !== undefined) {
    // The paymaster refuses maxCost > maxCostPerOp ("too expensive"); v0.6
    // with a paymaster prefunds (call + 3*verification + PVG) * maxFeePerGas.
    const gas = callGasLimit + 3n * verificationGasLimit + preVerificationGas;
    const affordable = caps.maxCostPerOp / gas;
    if (affordable < maxFeePerGas) maxFeePerGas = affordable;
  }
  if (maxFeePerGas < tip) throw new SponsorshipError("fee cap below tip");
  const over: string[] = [];
  if (preVerificationGas > caps.maxPreVerificationGas) over.push("preVerificationGas");
  if (verificationGasLimit > caps.maxVerificationGasLimit) over.push("verificationGasLimit");
  if (callGasLimit > caps.maxCallGasLimit) over.push("callGasLimit");
  if (over.length) throw new SponsorshipError(`operation too large to sponsor: ${over.join(", ")}`);
  return {
    preVerificationGas,
    verificationGasLimit,
    callGasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas: tip,
    paymasterAndData: paymaster as Hex,
  };
}

/**
 * Send a sponsored op. `bundler` is a viem BundlerClient created WITHOUT a
 * paymaster and with `account` set; `fees` gives the chain's fees (sponsor clamps them to the caps).
 */
export async function sendSponsoredUserOperation(args: {
  bundler: any;
  account: any;
  calls: readonly { to: Address; data?: Hex; value?: bigint }[];
  paymaster: Address;
  fees: () => Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  caps?: PaymasterCaps;
}): Promise<Hex> {
  const { bundler, account, calls, paymaster } = args;
  const fees = await args.fees();
  // 1. build the op without gas, then estimate it UNSPONSORED: paymasterAndData
  //    = 0x and a simulation-only balance override (the account has 0 ETH).
  const draft = await bundler.prepareUserOperation({
    account,
    calls,
    paymasterAndData: "0x",
    ...fees,
    parameters: ["factory", "fees", "nonce", "signature"],
  });
  const est = await bundler.estimateUserOperationGas({
    ...draft,
    account,
    paymasterAndData: "0x",
    stateOverride: [{ address: account.address, balance: 10n ** 18n }],
  });
  Object.assign(draft, est);
  // 2. sponsor within caps, 3. sign, 4. send as-is (no re-estimation)
  const op = {
    ...draft,
    ...sponsoredGasFields(draft, fees, paymaster, args.caps),
  };
  op.signature = await account.signUserOperation(op);
  // Send EXACTLY the signed op. viem's sendUserOperation re-prepares when given
  // an account, which can re-estimate gas after signing and void the signature.
  const { formatUserOperationRequest } = await import("viem/account-abstraction");
  return bundler.request({
    method: "eth_sendUserOperation",
    params: [formatUserOperationRequest(op), account.entryPoint.address],
  });
}
