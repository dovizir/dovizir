/**
 * Sponsored UserOperations for DovizirPaymaster (ERC-4337 EntryPoint v0.6).
 *
 * The paymaster's policy is on-chain and it has hard caps on every gas and fee
 * field (see DovizirPaymaster.sol). A bundler's gas ESTIMATION simulates with
 * very high limits, which the paymaster rightly refuses — so the estimate is
 * taken WITHOUT the paymaster (the bundler overrides the zero-ETH sender's
 * balance for simulation), then the paymaster's own validation overhead is
 * added, everything is clamped to the caps, and only then is the op signed.
 * No paymaster signing service exists: paymasterAndData is its address and the
 * operation's end time ({@link sponsoredPaymasterAndData}), or, for a USDT
 * top-up, its address and a signed token authorization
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

/** Paymaster validation (membership, quota and step-budget reads and writes, cold) on top
 *  of the account's own. The largest is a toman step for two parts (StepRouter) that the
 *  maintainer pays: about 137,000 over the account's padded estimate. */
export const PAYMASTER_VALIDATION_OVERHEAD = 160_000n;
/** What an ordinary payment's validation needs: an operation near the cap may go out with this. */
export const PAYMASTER_VALIDATION_LEAST = 90_000n;

export interface GasEstimate {
  preVerificationGas: bigint;
  verificationGasLimit: bigint;
  callGasLimit: bigint;
}

export class SponsorshipError extends Error {}

/** How long a sponsored operation can run after it was made, in seconds of
 *  chain time. The bundler guard asks for two minutes when it gets it. */
export const OP_LIFETIME_S = 300n;

/** The one nonce key of everything the app sends from an account. With viem's
 *  own choice (the time) an operation sent again was a second payment that
 *  could run next to the first; with one key at most one of them can. */
export const OP_NONCE_KEY = 0n;

/** paymasterAndData of a sponsored operation: the paymaster, then the last
 *  second (unix, 6 bytes) in which it may run. The paymaster refuses an
 *  operation without one, and the EntryPoint one that is over. */
export function sponsoredPaymasterAndData(paymaster: Address, validUntil: bigint): Hex {
  return (paymaster + toHex(validUntil, { size: 6 }).slice(2)) as Hex;
}

/** The end time of an operation made now, by the chain's clock. */
export async function operationEnd(client: any): Promise<bigint> {
  return (await client.getBlock()).timestamp + OP_LIFETIME_S;
}

/** An operation as it was signed: enough to find out how it ended. */
export interface SignedOperation {
  hash: Hex;
  nonce: bigint;
  /** The last second in which it may run; a self-paid one has none. */
  validUntil?: bigint;
  /** What it offers: another one with the same nonce replaces it in the bundler only for 10% more of both. */
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

async function signedOperation(bundler: any, account: any, op: any, validUntil?: bigint): Promise<SignedOperation> {
  const { getUserOperationHash } = await import("viem/account-abstraction");
  return {
    hash: getUserOperationHash({
      chainId: bundler.client.chain.id,
      entryPointAddress: account.entryPoint.address,
      entryPointVersion: account.entryPoint.version,
      userOperation: { ...op, sender: account.address },
    }),
    nonce: op.nonce,
    validUntil,
    maxFeePerGas: op.maxFeePerGas,
    maxPriorityFeePerGas: op.maxPriorityFeePerGas,
  };
}

/** Hands over EXACTLY the signed operation, once. viem's transport would repeat
 *  it when the answer is lost, and the answer to the repetition (a refusal,
 *  say) would hide that the first copy was taken. */
async function submit(bundler: any, account: any, op: any): Promise<Hex> {
  const { formatUserOperationRequest } = await import("viem/account-abstraction");
  return bundler.request(
    { method: "eth_sendUserOperation", params: [formatUserOperationRequest(op), account.entryPoint.address] },
    { retryCount: 0 },
  );
}

/** An operation the account pays for itself (or a paymaster service of `bundler` does).
 *  It has no end time: until its nonce is used, it can run. */
export async function sendSelfPaidUserOperation(args: {
  bundler: any;
  account: any;
  calls: readonly { to: Address; data?: Hex; value?: bigint }[];
  fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  /** As in {@link sendSponsoredUserOperation}. */
  onSigned?: (op: SignedOperation) => void;
}): Promise<Hex> {
  const { bundler, account, calls } = args;
  const op = await bundler.prepareUserOperation({ account, calls, nonce: await account.getNonce({ key: OP_NONCE_KEY }), ...args.fees });
  op.signature = await account.signUserOperation(op);
  args.onSigned?.(await signedOperation(bundler, account, op));
  return submit(bundler, account, op);
}

/**
 * Pure: turn an unsponsored estimate + fees into sponsored fields within caps.
 * Throws SponsorshipError when the op cannot fit (the caller can then fall
 * back to self-paid gas or split the batch) — never silently under-provisions.
 * `validUntil`: see {@link operationEnd}; without it, by this machine's clock.
 */
export function sponsoredGasFields(
  est: GasEstimate,
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
  paymaster: Address,
  caps: PaymasterCaps = DEFAULT_PAYMASTER_CAPS,
  validUntil: bigint = BigInt(Math.floor(Date.now() / 1000)) + OP_LIFETIME_S,
) {
  const pad = (g: bigint) => (g * 115n) / 100n; // 15% headroom on the estimate
  const preVerificationGas = pad(est.preVerificationGas);
  const own = pad(est.verificationGasLimit);
  let verificationGasLimit = own + PAYMASTER_VALIDATION_OVERHEAD;
  if (verificationGasLimit > caps.maxVerificationGasLimit && own + PAYMASTER_VALIDATION_LEAST <= caps.maxVerificationGasLimit)
    verificationGasLimit = caps.maxVerificationGasLimit;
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
    paymasterAndData: sponsoredPaymasterAndData(paymaster, validUntil),
  };
}

/**
 * Send a sponsored op. `bundler` is a viem BundlerClient created WITHOUT a
 * paymaster, with `account` and `client` set; `fees` gives the chain's fees (sponsor clamps them to the caps).
 * `onSigned` is told about the operation BEFORE it is sent: if the bundler's
 * answer is lost, the caller can still find out what became of it.
 */
export async function sendSponsoredUserOperation(args: {
  bundler: any;
  account: any;
  calls: readonly { to: Address; data?: Hex; value?: bigint }[];
  paymaster: Address;
  fees: () => Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  caps?: PaymasterCaps;
  onSigned?: (op: SignedOperation) => void;
}): Promise<Hex> {
  const { bundler, account, calls, paymaster } = args;
  const fees = await args.fees();
  // 1. build the op without gas, then estimate it UNSPONSORED: paymasterAndData
  //    = 0x and a simulation-only balance override (the account has 0 ETH).
  const draft = await bundler.prepareUserOperation({
    account,
    calls,
    nonce: await account.getNonce({ key: OP_NONCE_KEY }),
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
  const validUntil = await operationEnd(bundler.client);
  const op = {
    ...draft,
    ...sponsoredGasFields(draft, fees, paymaster, args.caps, validUntil),
  };
  op.signature = await account.signUserOperation(op);
  // viem's sendUserOperation re-prepares when given an account, which can
  // re-estimate gas after signing and void the signature.
  args.onSigned?.(await signedOperation(bundler, account, op, validUntil));
  return submit(bundler, account, op);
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
  /** As in {@link sendSponsoredUserOperation}. */
  onSigned?: (op: SignedOperation) => void;
}): Promise<Hex> {
  const { bundler, account, paymaster } = args;
  const fees = await args.fees();
  const draft = await bundler.prepareUserOperation({
    account,
    calls: [],
    nonce: await account.getNonce({ key: OP_NONCE_KEY }),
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
  // The paymaster ends a top-up one second before its authorization does.
  args.onSigned?.(await signedOperation(bundler, account, op, args.validBefore - 1n));
  return submit(bundler, account, op);
}
