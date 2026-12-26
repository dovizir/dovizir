/**
 * USDT from Tron to the desk's Celo account over Tether's Legacy Mesh
 * (LayerZero OFT), built for the sarraf's OWN Tron wallet: the wallet signs,
 * no Dovizir key or server is involved.
 *
 * Addresses from the network's official deployments list
 * (docs.tenet.network, the former docs.usdt0.to), checked on chain 2026-12-26:
 * the Tron contract's token() is Tron USDT and its peer for Celo is the Celo
 * contract, whose peer back is the Tron one and whose token() is Celo USDT.
 */
import { encodeAbiParameters, type Address } from "viem";

export const TRON_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
export const TRON_OFT = "TFG4wBaDQ8sHWWP1ACeSGnoNR6RRzevLPt";
export const CELO_OFT: Address = "0xf10E161027410128E63E75D0200Fb6d34b2db243";
/** LayerZero endpoint id of Celo. */
export const CELO_EID = 30125;
export const BRIDGE_URL = "https://tenet.network/transfer";
export const TRACK_URL = "https://layerzeroscan.com/tx/";

/** Typical energy of the two transactions (simulated and seen on mainnet). */
const APPROVE_ENERGY = 100_000;
const SEND_ENERGY = 235_000;
const BANDWIDTH_SUN = 1_000_000;
export const APPROVE_FEE_LIMIT = 30_000_000;
export const SEND_FEE_LIMIT = 100_000_000;

const SEND_PARAM = {
  type: "tuple",
  components: [
    { name: "dstEid", type: "uint32" },
    { name: "to", type: "bytes32" },
    { name: "amountLD", type: "uint256" },
    { name: "minAmountLD", type: "uint256" },
    { name: "extraOptions", type: "bytes" },
    { name: "composeMsg", type: "bytes" },
    { name: "oftCmd", type: "bytes" },
  ],
} as const;

export const QUOTE_OFT = "quoteOFT((uint32,bytes32,uint256,uint256,bytes,bytes,bytes))";
export const QUOTE_SEND = "quoteSend((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),bool)";
export const SEND = "send((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),(uint256,uint256),address)";

/** The recipient on Celo: the 20-byte address, left-padded to 32 bytes. */
export const celoRecipient = (to: Address) => `0x${to.slice(2).toLowerCase().padStart(64, "0")}` as const;

const sendParam = (to: Address, amount: bigint, min: bigint) => ({
  dstEid: CELO_EID,
  to: celoRecipient(to),
  amountLD: amount,
  minAmountLD: min,
  extraOptions: "0x",
  composeMsg: "0x",
  oftCmd: "0x",
}) as const;

export const quoteOftData = (to: Address, amount: bigint) =>
  encodeAbiParameters([SEND_PARAM], [sendParam(to, amount, 0n)]).slice(2);

export const quoteSendData = (to: Address, amount: bigint, min: bigint) =>
  encodeAbiParameters([SEND_PARAM, { type: "bool" }], [sendParam(to, amount, min), false]).slice(2);

/** `refund` is the sender's Tron address as its 20-byte EVM form. */
export const sendData = (to: Address, amount: bigint, min: bigint, nativeFee: bigint, refund: Address) =>
  encodeAbiParameters(
    [SEND_PARAM, { type: "tuple", components: [{ type: "uint256" }, { type: "uint256" }] }, { type: "address" }],
    [sendParam(to, amount, min), [nativeFee, 0n], refund],
  ).slice(2);

const word = (hex: string, i: number) => BigInt(`0x${hex.slice(i * 64, (i + 1) * 64) || "0"}`);

export interface TronQuote {
  amount: bigint;
  /** What arrives on Celo. */
  received: bigint;
  /** The most one send can carry right now. */
  max: bigint;
  /** The delivery fee, in sun (1 TRX = 1,000,000 sun). */
  nativeFee: bigint;
  /** Estimated Tron network cost of approve + send with no staked energy, sun. */
  networkFee: bigint;
}

/** The parts of TronLink's injected `tronWeb` used here. */
export interface TronWeb {
  defaultAddress: { base58: string | false; hex: string | false };
  address: { toHex(a: string): string };
  transactionBuilder: {
    triggerConstantContract(c: string, fn: string, options: object, params: object[], from: string): Promise<any>;
    triggerSmartContract(c: string, fn: string, options: object, params: object[], from: string): Promise<any>;
  };
  trx: {
    sign(tx: unknown): Promise<unknown>;
    sendRawTransaction(tx: unknown): Promise<any>;
    getChainParameters(): Promise<{ key: string; value?: number }[]>;
    getBalance(a: string): Promise<number>;
  };
}

declare global {
  interface Window {
    tronWeb?: TronWeb;
    tronLink?: { request(a: { method: string }): Promise<unknown>; tronWeb?: TronWeb };
  }
}

export class TronError extends Error {
  constructor(public readonly code: "no-wallet" | "wrong-network" | "over-limit" | "rejected" | "not-enough") {
    super(code);
  }
}

export async function connectTron(): Promise<{ tron: TronWeb; owner: string }> {
  await window.tronLink?.request({ method: "tron_requestAccounts" });
  const tron = window.tronLink?.tronWeb || window.tronWeb;
  const owner = tron?.defaultAddress.base58;
  if (!tron || !owner) throw new TronError("no-wallet");
  return { tron, owner };
}

/** A 20-byte EVM form of a base58 Tron address. */
export const tronToEvm = (tron: TronWeb, a: string) => `0x${tron.address.toHex(a).slice(2)}` as Address;

async function read(tron: TronWeb, owner: string, contract: string, fn: string, rawParameter: string): Promise<string> {
  const r = await tron.transactionBuilder.triggerConstantContract(contract, fn, { rawParameter }, [], owner);
  const hex = r?.constant_result?.[0];
  if (!hex || r?.result?.message) throw new TronError("wrong-network");
  return hex;
}

const addressWord = (tron: TronWeb, a: string) => tronToEvm(tron, a).slice(2).toLowerCase().padStart(64, "0");
const uintWord = (v: bigint) => v.toString(16).padStart(64, "0");

/**
 * Refuse anything but the real contracts on Tron mainnet: the token and the
 * Celo peer are read back before an amount is shown or signed.
 */
export async function checkRoute(tron: TronWeb, owner: string): Promise<void> {
  const token = await read(tron, owner, TRON_OFT, "token()", "");
  const peer = await read(tron, owner, TRON_OFT, "peers(uint32)", uintWord(BigInt(CELO_EID)));
  const okToken = token.slice(-40).toLowerCase() === tronToEvm(tron, TRON_USDT).slice(2).toLowerCase();
  if (!okToken || peer.slice(-40).toLowerCase() !== CELO_OFT.slice(2).toLowerCase()) throw new TronError("wrong-network");
}

export async function quoteTron(tron: TronWeb, owner: string, to: Address, amount: bigint): Promise<TronQuote> {
  await checkRoute(tron, owner);
  const oft = await read(tron, owner, TRON_OFT, QUOTE_OFT, quoteOftData(to, amount));
  // (OFTLimit{min,max}, OFTFeeDetail[] offset, OFTReceipt{sent,received}, …)
  const max = word(oft, 1);
  const received = word(oft, 4);
  if (amount > max) throw Object.assign(new TronError("over-limit"), { max });
  const fee = await read(tron, owner, TRON_OFT, QUOTE_SEND, quoteSendData(to, amount, received));
  const params = await tron.trx.getChainParameters();
  const energySun = params.find((p) => p.key === "getEnergyFee")?.value ?? 100;
  return {
    amount,
    received,
    max,
    nativeFee: word(fee, 0),
    networkFee: BigInt((APPROVE_ENERGY + SEND_ENERGY) * energySun + BANDWIDTH_SUN),
  };
}

export async function tronBalances(tron: TronWeb, owner: string): Promise<{ usdt: bigint; trx: bigint }> {
  const hex = await read(tron, owner, TRON_USDT, "balanceOf(address)", addressWord(tron, owner));
  return { usdt: word(hex, 0), trx: BigInt(await tron.trx.getBalance(owner)) };
}

const allowance = async (tron: TronWeb, owner: string) =>
  word(await read(tron, owner, TRON_USDT, "allowance(address,address)", addressWord(tron, owner) + addressWord(tron, TRON_OFT)), 0);

/** Build, have the wallet sign, broadcast. Returns the transaction id. */
async function submit(tron: TronWeb, owner: string, contract: string, fn: string, options: object): Promise<string> {
  const built = await tron.transactionBuilder.triggerSmartContract(contract, fn, options, [], owner);
  if (!built?.result?.result) throw new TronError("rejected");
  const signed = await tron.trx.sign(built.transaction);
  const sent = await tron.trx.sendRawTransaction(signed);
  if (!sent?.result) throw new TronError("rejected");
  return sent.txid ?? built.transaction.txID;
}

/** Approve exactly this amount. Tether's Tron USDT refuses to change a
 *  non-zero allowance, so that is cleared first. */
export async function approveTron(tron: TronWeb, owner: string, amount: bigint, wait = 3_000): Promise<void> {
  const until = async (v: bigint) => {
    for (let i = 0; i < 40; ++i) {
      if ((await allowance(tron, owner)) === v) return;
      await new Promise((r) => setTimeout(r, wait));
    }
    throw new TronError("rejected");
  };
  const set = async (v: bigint) => {
    const rawParameter = addressWord(tron, TRON_OFT) + uintWord(v);
    await submit(tron, owner, TRON_USDT, "approve(address,uint256)", { rawParameter, feeLimit: APPROVE_FEE_LIMIT });
    await until(v);
  };
  const now = await allowance(tron, owner);
  if (now === amount) return;
  if (now !== 0n) await set(0n);
  await set(amount);
}

export async function sendTron(tron: TronWeb, owner: string, to: Address, q: TronQuote): Promise<string> {
  return submit(tron, owner, TRON_OFT, SEND, {
    rawParameter: sendData(to, q.amount, q.received, q.nativeFee, tronToEvm(tron, owner)),
    callValue: Number(q.nativeFee),
    feeLimit: SEND_FEE_LIMIT,
  });
}
