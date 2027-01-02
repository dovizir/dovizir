/**
 * {SealChain} over viem. The opener is a Coinbase Smart Wallet owned by
 * SEAL_OPENER_KEY that sends through our own bundler: it holds no money, and the
 * paymaster charges its gas to the payer's sarraf (StepRouter keeps the budget).
 */
import { BaseError, encodeFunctionData, http, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createBundlerClient, formatUserOperationRequest, toCoinbaseSmartAccount } from "viem/account-abstraction";
import { iouTokenAbi, openSealData, OP_LIFETIME_S, PAYMASTER_VALIDATION_OVERHEAD, readPaymasterCaps, refundSealData, sealedPayAbi, sponsoredGasFields, type PaymasterCaps } from "@dovizir/sdk";
import type { Answer, Openers, SealChain, SealRow, SealStep } from "./sealed-pay.js";

type Hex = `0x${string}`;

/** With sponsoredGasFields' 15% on top: 299,999, just inside the 300,000 the
 *  paymaster allows such a step. An estimate would be too low: the contract
 *  insists on 160,000 being left when it delivers, and returning the money in
 *  the same call, if the account refuses it after all, takes 244,000 in all. */
const STEP_CALL_GAS = 260_869n;
/** What the step is tried with first. The transaction's own cost comes out of it, the real one's does not. */
const STEP_DRY_GAS = 300_000n;
/** StepRouter + SealedPay.stepOf reads and first-of-the-day counters, cold, on
 *  top of what every sponsored op gets. */
const STEP_VALIDATION_GAS = 300_000n;
/** What a delivery gets (SealedPay.DELIVER_GAS) plus a transaction's own cost. */
const DELIVERY_CALL_GAS = 180_000n;
/** Nonce lanes start here (any 192-bit key but the wallet's reserved 8453). */
const LANE_BASE = 1_000n;
/** An op that has not been answered is simply tried again; never hang on one. */
const TIMEOUT_MS = 15_000;

/** The opener's address: what DeployV1's SEAL_OPENER / SealedPay.setOpener must name. */
export async function sealOpenerAccount(client: PublicClient, key: Hex) {
  return toCoinbaseSmartAccount({ client: client as never, owners: [privateKeyToAccount(key)], version: "1.1" });
}

const stepData = (step: SealStep, r: SealRow): Hex =>
  step === "open" ? openSealData({ ...r, to: r.recipient }) : refundSealData(r, r.seal);

/** When a step sent now ends: as every operation, but never at or after `before`. */
export const lastSecond = (now: bigint, before?: bigint): bigint => {
  const end = now + OP_LIFETIME_S;
  return before !== undefined && before <= end ? before - 1n : end;
};

export function viemSealChain(o: {
  client: PublicClient;
  chainId: number;
  sealedPay: Hex;
  iou: Hex;
  paymaster: Hex;
  bundlerUrl: string;
  key: Hex;
}): SealChain & { openers(): Promise<Openers> } {
  const { client } = o;
  // Needs the chain, which may be down when the server starts: made on first use, kept once it worked.
  let made: Awaited<ReturnType<typeof make>> | null = null;
  async function make() {
    const account = await sealOpenerAccount(client, o.key);
    const bundler = createBundlerClient({ account, client, transport: http(o.bundlerUrl, { timeout: TIMEOUT_MS }) });
    const caps: PaymasterCaps = await readPaymasterCaps(client, o.paymaster);
    return { account, bundler, caps };
  }
  const ready = async () => (made ??= await make());

  /** An eth_call at `blockNumber`: did it go through, was it refused, or could
   *  we not ask (a node that has not got that block yet, for one)? */
  async function dry(from: Hex, to: Hex, data: Hex, gas: bigint, blockNumber: bigint): Promise<Answer> {
    try {
      await client.call({ account: from, to, data, gas, blockNumber });
      return "yes";
    } catch (e) {
      const refused =
        e instanceof BaseError &&
        !!e.walk((x) => (x as Error).name === "ExecutionRevertedError" || (x as { code?: number }).code === 3);
      return refused ? "no" : "unknown";
    }
  }

  return {
    async openers() {
      const named = await client.readContract({ address: o.sealedPay, abi: sealedPayAbi, functionName: "opener" });
      return { named, ours: (await ready()).account.address };
    },
    async states(keys) {
      const { number, timestamp } = await client.getBlock();
      const states = await client.readContract({ address: o.sealedPay, abi: sealedPayAbi, functionName: "statesOf", args: [keys], blockNumber: number });
      return { states: [...states], time: Number(timestamp), block: number };
    },
    accepts: (r, block) =>
      dry(o.sealedPay, o.iou, encodeFunctionData({ abi: iouTokenAbi, functionName: "safeTransferFrom", args: [o.sealedPay, r.recipient, r.id, r.amount, "0x"] }), DELIVERY_CALL_GAS, block),
    works: async (step, r, block) => dry((await ready()).account.address, o.sealedPay, stepData(step, r), STEP_DRY_GAS, block),
    async send(step, r, lane, before) {
      const { account, bundler, caps } = await ready();
      const block = await client.getBlock();
      const tip = 1_000_000n; // 0.001 gwei, as the app; sponsoredGasFields clamps both to the caps
      const fees = { maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + tip, maxPriorityFeePerGas: tip };
      const nonce = await account.getNonce({ key: LANE_BASE + BigInt(lane) });
      const calls = [{ to: o.sealedPay, data: stepData(step, r) }];
      const draft = (await bundler.prepareUserOperation({
        account, calls, nonce, paymasterAndData: "0x", ...fees, parameters: ["factory", "fees", "nonce", "signature"],
      } as never)) as Record<string, unknown>;
      const est = (await bundler.estimateUserOperationGas({
        ...draft, account, paymasterAndData: "0x", stateOverride: [{ address: account.address, balance: 10n ** 18n }],
      } as never)) as { preVerificationGas: bigint; verificationGasLimit: bigint };
      // The first op also deploys the account, which leaves less room under the cap.
      const room = ((caps.maxVerificationGasLimit - PAYMASTER_VALIDATION_OVERHEAD) * 100n) / 115n;
      const wanted = est.verificationGasLimit + STEP_VALIDATION_GAS;
      const op: Record<string, unknown> = {
        ...draft,
        ...sponsoredGasFields(
          { ...est, verificationGasLimit: wanted < room ? wanted : room, callGasLimit: STEP_CALL_GAS },
          fees, o.paymaster, caps, lastSecond(block.timestamp, before),
        ),
      };
      op.signature = await account.signUserOperation({ ...op, chainId: o.chainId } as never);
      await bundler.request({
        method: "eth_sendUserOperation",
        params: [formatUserOperationRequest(op as never), account.entryPoint.address],
      });
    },
  };
}
