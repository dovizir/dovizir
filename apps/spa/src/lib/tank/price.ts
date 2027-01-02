/**
 * The price a tank exchange is held to. The maintainer can replace the exchange
 * (setTopUpSwap, at once), so its own quote proves nothing: a replaced one could
 * quote next to nothing, and a minimum made from that quote would protect nobody.
 * CostTreasury.priceRef cannot be replaced: the public pool's 30-minute average
 * (TwapPriceRef). Its address comes from the app's configuration, never from the
 * paymaster.
 */
import { encodeFunctionData, erc20Abi, maxUint256, parseAbi, type Address, type PublicClient } from "viem";
import { minimumOut, surelySold, tankAbi, tankSwapAbi } from "@dovizir/sdk";

const treasuryAbi = parseAbi(["function priceRef() view returns (address)"]);
const priceRefAbi = parseAbi([
  "function minCelo(uint256 usdtAmount) view returns (uint256)",
  "function celoToUsdt(uint256 celoAmount) view returns (uint256)",
]);

/** What TwapPriceRef.minCelo takes off the average (MIN_PERCENT); celoToUsdt takes nothing off. */
const LEAST_PERCENT = 97n;

/** `message` of the refusal: the exchange offers less than the average price allows, or the price cannot be read. */
export const BAD_PRICE = "bad-price";
/** The app was built without the address of the price: waiting will not help. */
export const NO_PRICE = "no-price";

type Reader = Pick<PublicClient, "readContract">;

async function priceRef(pc: Reader): Promise<Address> {
  const treasury = process.env.NEXT_PUBLIC_COST_TREASURY_ADDRESS ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(treasury)) throw new Error(NO_PRICE);
  const ref = await pc.readContract({ address: treasury as Address, abi: treasuryAbi, functionName: "priceRef" });
  if (BigInt(ref) === 0n) throw new Error(BAD_PRICE);
  return ref;
}

/** The higher of the exchange's own quote less slippage, and the least the average price allows. */
function held(quote: bigint, least: bigint): bigint {
  if (least <= 0n || quote < least) throw new Error(BAD_PRICE);
  const own = minimumOut(quote);
  return own > least ? own : least;
}

/** The least CELO a top-up of `usdt` must bring. */
export async function topUpMinimum(pc: Reader, swap: Address, usdt: bigint): Promise<bigint> {
  const ref = await priceRef(pc);
  const [quote, least] = await Promise.all([
    pc.readContract({ address: swap, abi: tankSwapAbi, functionName: "quoteUsdtToCelo", args: [usdt] }),
    pc.readContract({ address: ref, abi: priceRefAbi, functionName: "minCelo", args: [usdt] }),
  ]);
  return held(quote, least);
}

/** The least USDT that taking back a tank of `celo` must bring (`maxCostPerOp`: what this step itself may cost). */
export async function takeBackMinimum(pc: Reader, swap: Address, celo: bigint, maxCostPerOp: bigint): Promise<bigint> {
  const sold = surelySold(celo, maxCostPerOp);
  const ref = await priceRef(pc);
  const [quote, worth] = await Promise.all([
    pc.readContract({ address: swap, abi: tankSwapAbi, functionName: "quoteCeloToUsdt", args: [sold] }),
    pc.readContract({ address: ref, abi: priceRefAbi, functionName: "celoToUsdt", args: [sold] }),
  ]);
  return held(quote, (worth * LEAST_PERCENT) / 100n);
}

/**
 * Takes the whole tank out, sells it, and proves the USDT came, in one atomic
 * batch. The CELO passes through the exchange, which alone would check its own
 * minimum; so the last call sends this account its own USDT, `held` and the
 * minimum together, which fails, and undoes everything, unless both are there.
 */
export function takeBackCalls(x: { paymaster: Address; swap: Address; usdt: Address; me: Address; held: bigint; least: bigint }) {
  return [
    { to: x.paymaster, data: encodeFunctionData({ abi: tankAbi, functionName: "withdraw", args: [x.swap, maxUint256] }) },
    { to: x.swap, data: encodeFunctionData({ abi: tankSwapAbi, functionName: "sellCelo", args: [x.least, x.me] }) },
    { to: x.usdt, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [x.me, x.held + x.least] }) },
  ];
}
