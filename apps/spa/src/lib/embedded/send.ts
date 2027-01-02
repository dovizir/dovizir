/**
 * The one way a smart account sends: a UserOperation through the bundler,
 * sponsored by DovizirPaymaster when it accepts (the sarraf's tank pays), else
 * self-paid if the account holds gas. Used by the wagmi connector (one call) and by account recovery
 * (atomic batches, and accounts signed by a recovery key).
 *
 * No payment twice: every operation of an account uses the same nonce sequence,
 * so one sent again can only replace the one before it, and a sponsored one
 * ends after five minutes. They go out one after the other.
 */
import { createPublicClient, http, parseAbi, type Address, type Hex } from "viem";
import { createBundlerClient, type SmartAccount } from "viem/account-abstraction";
import {
  getAddresses,
  getChain,
  getRpcUrl,
  OP_NONCE_KEY,
  readPaymasterCaps,
  sendFuelUserOperation,
  sendSponsoredUserOperation,
  type SignedOperation,
  SponsorshipError,
  tankAbi,
  type PaymasterCaps,
} from "@dovizir/sdk";
import { topUpMinimum } from "@/lib/tank/price";
import { fateAt, mined, unanswered } from "./mined";
import { sponsorMessage } from "./sponsor-message";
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
const caps = (pub: ReturnType<typeof client>, paymaster: Address) =>
  (capsP ??= readPaymasterCaps(pub, paymaster).catch((e) => { capsP = undefined; throw e; }));
const paymasterAddress = () => (process.env.NEXT_PUBLIC_PAYMASTER_ADDRESS || undefined) as Address | undefined;

/** The chain's fees (2x base + a small tip); sponsor.ts clamps them to the caps. */
const chainFees = (pub: ReturnType<typeof client>) => async () => {
  const block = await pub.getBlock();
  const tip = 1_000_000n; // 0.001 gwei
  return { maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + tip, maxPriorityFeePerGas: tip };
};

/** The last send of each account: the next one needs its nonce. */
const last = new Map<Address, Promise<unknown>>();

/** Sends `calls` as ONE operation and returns the settlement transaction hash. */
export function sendFromAccount(account: SmartAccount, calls: Call[]): Promise<Hex> {
  return inTurn(account.address, () => sendNow(account, calls));
}

function inTurn(address: Address, send: () => Promise<Hex>): Promise<Hex> {
  const sending = (last.get(address) ?? Promise.resolve()).then(send);
  last.set(address, sending.catch(() => {}));
  return sending;
}

async function sendNow(account: SmartAccount, calls: Call[]): Promise<Hex> {
  const aa = aaConfig();
  const pub = client();
  // v1: DovizirPaymaster — an on-chain policy, no signing service.
  const paymaster = paymasterAddress();
  const fees = chainFees(pub);
  // First endpoint of the fallback list; rotation on failure arrives with
  // the multi-endpoint transport.
  const transport = http(aa.bundlerUrls[0]);
  const b = paymaster
    ? createBundlerClient({ account, client: pub, transport })
    : createBundlerClient({ client: pub, transport, paymaster: aa.paymasterUrl ? true : undefined });
  let signed: SignedOperation | undefined;
  /** Self-paid: it has no end time, so only the next operation, with the same nonce, ends it. */
  const selfPaid = async (extra: object): Promise<Hex> => {
    const nonce = await account.getNonce({ key: OP_NONCE_KEY });
    let hash: Hex;
    try {
      hash = await b.sendUserOperation({ account, calls, nonce, ...extra });
    } catch (e) {
      throw unanswered(e) ? new Error(sponsorMessage("unconfirmed")) : e;
    }
    return settle(pub, b, account, hash, { nonce });
  };
  if (paymaster) {
    let hash: Hex;
    try {
      hash = await sendSponsoredUserOperation({
        bundler: b, account, calls, paymaster, fees, caps: await caps(pub, paymaster), onSigned: (op) => { signed = op; },
      });
    } catch (e) {
      // The answer was lost: the bundler may have it, so find out.
      if (signed && unanswered(e)) return settle(pub, b, account, signed.hash, signed);
      // Not sponsorable (e.g. the sarraf's tank is empty): self-pay ONLY if
      // the account holds gas; otherwise say why, in the reader's language.
      const why = String((e as Error)?.message ?? e);
      const refused = e instanceof SponsorshipError || /AA3\d|Paymaster:/.test(why);
      if (!refused || (await pub.getBalance({ address: account.address })) === 0n) {
        if (/tank empty/.test(why)) throw new Error(sponsorMessage("tankEmpty"));
        throw e;
      }
      return selfPaid(await fees());
    }
    return settle(pub, b, account, hash, signed);
  }
  return selfPaid({});
}

const nonceAbi = parseAbi(["function getNonce(address, uint192) view returns (uint256)"]);

/** Waits for the op, then until our RPC shows its effects. */
async function settle(
  pub: ReturnType<typeof client>, b: any, account: SmartAccount, hash: Hex, op?: { nonce: bigint; validUntil?: bigint },
): Promise<Hex> {
  const fate = op && (async () => {
    const { number: blockNumber, timestamp } = await pub.getBlock();
    const nonce = await pub.readContract({
      address: account.entryPoint.address, abi: nonceAbi, functionName: "getNonce", args: [account.address, OP_NONCE_KEY], blockNumber,
    });
    return fateAt(op, { nonce, timestamp });
  });
  const receipt = await mined(b, hash, { fate });
  if (!receipt.success) throw new Error("operation reverted");
  /*
   * Wait (bounded) until OUR RPC also sees the account deployed. Public RPCs
   * (Celo's forno) load-balance over replicas that can lag a block: the next op
   * would otherwise be built with initCode again and fail AA10 "sender already
   * constructed". viem caches isDeployed once true. Then one block past the op,
   * so reads (allowances, balances) and the next simulation see its effects.
   */
  const nap = () => new Promise((r) => setTimeout(r, 500));
  // It is done by now: a failed read here must not make it look undone.
  for (let i = 0; i < 30 && !(await account.isDeployed().catch(() => false)); i++) await nap();
  for (let i = 0; i < 30 && (await pub.getBlockNumber({ cacheTime: 0 }).catch(() => 0n)) <= receipt.receipt.blockNumber; i++) await nap();
  // The next operation reads its nonce from the same RPC.
  for (let i = 0; op && i < 30 && (await account.getNonce({ key: OP_NONCE_KEY }).catch(() => 0n)) <= op.nonce; i++) await nap();
  return receipt.receipt.transactionHash;
}

/** This device's own smart account sends an atomic batch. */
export async function sendBatch(calls: Call[]): Promise<Hex> {
  const cred = peekCredential();
  if (!cred || !aaConfig().enabled) throw new Error("passkeys-required");
  return sendFromAccount((await getSmartAccount(cred)) as unknown as SmartAccount, calls);
}

/**
 * Fill this device's own tank from its USDT (the paymaster swaps it for the
 * network's coin). Works with an empty tank and no coin; the phone asks twice.
 * Throws "top-up-failed" when the swap did not go through (USDT returned), and
 * BAD_PRICE (price.ts) before anything is signed when the swap offers too little.
 */
export async function sendFuel(usdtAmount: bigint): Promise<Hex> {
  const cred = peekCredential();
  const paymaster = paymasterAddress();
  const aa = aaConfig();
  if (!cred || !aa.enabled || !paymaster) throw new Error("passkeys-required");
  const account = (await getSmartAccount(cred)) as unknown as SmartAccount;
  return inTurn(account.address, () => sendFuelNow(account, paymaster, aa.bundlerUrls[0], usdtAmount));
}

/** How long a top-up can run: it asks for two signatures, and the wait for it (mined.ts) is as long. */
const FUEL_LIFETIME_S = 600n;

async function sendFuelNow(account: SmartAccount, paymaster: Address, bundlerUrl: string, usdtAmount: bigint): Promise<Hex> {
  const pub = client();
  const b = createBundlerClient({ account, client: pub, transport: http(bundlerUrl) });
  const erc20 = parseAbi(["function name() view returns (string)"]);
  const token = getAddresses().usdt as Address;
  const tank = () => pub.readContract({ address: paymaster, abi: tankAbi, functionName: "tankOf", args: [account.address] });
  const [swap, tokenName, block, before] = await Promise.all([
    pub.readContract({ address: paymaster, abi: tankAbi, functionName: "topUpSwap" }),
    pub.readContract({ address: token, abi: erc20, functionName: "name" }),
    pub.getBlock(),
    tank(),
  ]);
  const minCeloOut = await topUpMinimum(pub, swap, usdtAmount);
  let signed: SignedOperation | undefined;
  const hash = await sendFuelUserOperation({
    bundler: b,
    account,
    paymaster,
    token,
    tokenName,
    chainId: getChain().id,
    usdtAmount,
    minCeloOut,
    validBefore: block.timestamp + FUEL_LIFETIME_S,
    fees: chainFees(pub),
    caps: await caps(pub, paymaster),
    onSigned: (op) => { signed = op; },
  }).catch((e) => {
    if (signed && unanswered(e)) return signed.hash; // the bundler may have it: find out
    throw e;
  });
  const tx = await settle(pub, b, account, hash, signed);
  if ((await tank()) <= before) throw new Error("top-up-failed");
  return tx;
}
