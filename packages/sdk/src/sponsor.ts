/**
 * Sponsored UserOperations for DovizirPaymaster (ERC-4337 EntryPoint v0.6).
 *
 * The paymaster's policy is on-chain and it has hard caps on every gas and fee
 * field (see DovizirPaymaster.sol). A bundler's gas ESTIMATION simulates with
 * very high limits, which the paymaster rightly refuses — so the estimate is
 * taken WITHOUT the paymaster (the bundler overrides the zero-ETH sender's
 * balance for simulation), then the paymaster's own validation overhead is
 * added, everything is clamped to the caps, and only then is the op signed.
 * No paymaster signing service exists: paymasterAndData is just its address,
 * except for a USDT top-up, which appends a signed token authorization
 * ({@link sendFuelUserOperation}). Members pay nothing: the paymaster charges
 * the gas to their sarraf's tank (tank.ts).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { encodeAbiParameters, parseErc6492Signature, toHex, type Address, type Hex } from "viem";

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

/** The paymaster needs this much verificationGasLimit to swap in postOp
 *  (MIN_FUEL_VERIFICATION_GAS), and this much on top of the account's own
 *  estimate to check the token authorization. */
export const FUEL_VERIFICATION_FLOOR = 600_000n;
export const FUEL_VALIDATION_OVERHEAD = 250_000n;
/** Smallest top-up (MIN_FUEL_USDT, 6 decimals). */
export const MIN_FUEL_USDT = 2_000_000n;

const FUEL_TUPLE = [
  {
    type: "tuple",
    components: [
      { name: "usdtAmount", type: "uint256" },
      { name: "minCeloOut", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
  },
] as const;

export interface Fuel {
  usdtAmount: bigint;
  minCeloOut: bigint;
  validBefore: bigint;
  nonce: Hex;
  signature: Hex;
}

/** paymasterAndData of a top-up: the paymaster, then abi.encode(Fuel). */
export function fuelPaymasterAndData(paymaster: Address, fuel: Fuel): Hex {
  return (paymaster + encodeAbiParameters(FUEL_TUPLE, [fuel]).slice(2)) as Hex;
}

/** The EIP-3009 message that lets the paymaster take `value` USDT from the
 *  account. Tether's USDT on Celo: name "Tether USD", version "1". */
export function fuelAuthorization(args: {
  token: Address;
  tokenName: string;
  chainId: number;
  from: Address;
  paymaster: Address;
  value: bigint;
  validBefore: bigint;
  nonce: Hex;
}) {
  return {
    domain: { name: args.tokenName, version: "1", chainId: args.chainId, verifyingContract: args.token },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message: {
      from: args.from,
      to: args.paymaster,
      value: args.value,
      validAfter: 0n,
      validBefore: args.validBefore,
      nonce: args.nonce,
    },
  } as const;
}

/** Gas fields of a top-up op: the usual ones, with room for the token check,
 *  the swap in postOp and the longer paymasterAndData. */
export function fuelGasFields(
  est: GasEstimate,
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
  paymaster: Address,
  caps: PaymasterCaps,
  paymasterDataBytes: number,
) {
  const pad = (g: bigint) => (g * 115n) / 100n;
  const wanted = pad(est.verificationGasLimit) + FUEL_VALIDATION_OVERHEAD;
  let verificationGasLimit = wanted > FUEL_VERIFICATION_FLOOR ? wanted : FUEL_VERIFICATION_FLOOR;
  // A first op deploys the account: the cap still leaves the check its room.
  if (verificationGasLimit > caps.maxVerificationGasLimit) verificationGasLimit = caps.maxVerificationGasLimit;
  if (verificationGasLimit < pad(est.verificationGasLimit) + 150_000n) {
    throw new SponsorshipError("operation too large to sponsor: verificationGasLimit");
  }
  const preVerificationGas = pad(est.preVerificationGas) + 16n * BigInt(paymasterDataBytes);
  const callGasLimit = pad(est.callGasLimit);
  const tip = fees.maxPriorityFeePerGas < caps.maxPriorityFeePerGas ? fees.maxPriorityFeePerGas : caps.maxPriorityFeePerGas;
  let maxFeePerGas = fees.maxFeePerGas < caps.maxFeePerGas ? fees.maxFeePerGas : caps.maxFeePerGas;
  const gas = callGasLimit + 3n * verificationGasLimit + preVerificationGas;
  if (caps.maxCostPerOp !== undefined && caps.maxCostPerOp / gas < maxFeePerGas) maxFeePerGas = caps.maxCostPerOp / gas;
  if (maxFeePerGas < tip) throw new SponsorshipError("fee cap below tip");
  if (preVerificationGas > caps.maxPreVerificationGas || callGasLimit > caps.maxCallGasLimit) {
    throw new SponsorshipError("operation too large to sponsor");
  }
  return {
    preVerificationGas,
    verificationGasLimit,
    callGasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas: tip,
    paymasterAndData: paymaster as Hex,
    /** The paymaster's maxCost: the top-up's minimum must be at least this. */
    maxCost: gas * maxFeePerGas,
  };
}

/**
 * Top up the account's own tank with its USDT, in one op that works with an
 * empty tank and no CELO. The account signs twice: the token authorization,
 * then the op. `minCeloOut` is the least CELO the swap may give.
 */
export async function sendFuelUserOperation(args: {
  bundler: any;
  account: any;
  paymaster: Address;
  token: Address;
  tokenName: string;
  chainId: number;
  usdtAmount: bigint;
  minCeloOut: bigint;
  /** Unix seconds (chain time) until which the authorization is good. */
  validBefore: bigint;
  fees: () => Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  caps: PaymasterCaps;
}): Promise<Hex> {
  const { bundler, account, paymaster } = args;
  const fees = await args.fees();
  const draft = await bundler.prepareUserOperation({
    account,
    calls: [],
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
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const signed = await account.signTypedData(
    fuelAuthorization({
      token: args.token,
      tokenName: args.tokenName,
      chainId: args.chainId,
      from: account.address,
      paymaster,
      value: args.usdtAmount,
      validBefore: args.validBefore,
      nonce,
    }),
  );
  // Before an account exists its signature comes wrapped (ERC-6492); the token
  // checks it after deployment, so it needs the inner one.
  const paymasterAndData = fuelPaymasterAndData(paymaster, {
    usdtAmount: args.usdtAmount,
    minCeloOut: args.minCeloOut,
    validBefore: args.validBefore,
    nonce,
    signature: parseErc6492Signature(signed).signature,
  });
  const { maxCost, ...gas } = fuelGasFields(draft, fees, paymaster, args.caps, (paymasterAndData.length - 2) / 2);
  if (args.minCeloOut < maxCost) throw new SponsorshipError("top-up too small for the network fee");
  const op = { ...draft, ...gas, paymasterAndData };
  op.signature = await account.signUserOperation(op);
  const { formatUserOperationRequest } = await import("viem/account-abstraction");
  return bundler.request({
    method: "eth_sendUserOperation",
    params: [formatUserOperationRequest(op), account.entryPoint.address],
  });
}
