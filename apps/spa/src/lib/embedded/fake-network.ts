/**
 * For the tests: one address that answers like our RPC and our bundler (Alto
 * 0.0.21: one operation per nonce, a second one takes its place only for 10%
 * more of both fees), behind `fetch`, so that viem's real clients are used.
 */
import { vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Hex } from "viem";
import { entryPoint06Address as EP, getUserOperationHash } from "viem/account-abstraction";

export const ME = "0x1111111111111111111111111111111111111111" as const;
export const PAYMASTER = "0x610178dA211FEF7D417bC0e6FeD39F05609AD788" as const;
const CHAIN = 31337;
const event = parseAbi(["event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)"]);
const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}` as Hex;
const word = (n: bigint) => encodeAbiParameters([{ type: "uint256" }], [n]);

export interface Op { hash: Hex; nonce: bigint; fee: bigint; tip: bigint; callData: Hex; end: bigint | null }

export function network() {
  const w = {
    time: 1_900_000_000n,
    block: 1_000n,
    nonce: 4n,
    /** The account's own coin. */
    coin: 0n,
    /** The paymaster accepts. */
    tank: true,
    /** What the bundler takes is included at once. */
    quick: true,
    /** Is what is included carried out? */
    success: true,
    /** The chain does not answer. */
    deaf: false,
    /** The node does not keep the EntryPoint's events, nor the bundler receipts. */
    forgetful: false,
    /** The answers to the next sends that are taken are lost. */
    lose: 0,
    /** Says no before the operation reaches the bundler: the guard. */
    guard: null as null | (() => { status?: number; code: number; message: string } | null),
    /** Every eth_sendUserOperation that arrived. */
    received: [] as Op[],
    waiting: [] as Op[],
    ran: [] as (Op & { success: boolean; block: bigint; tx: Hex })[],
    fuelled: true,
    include() {
      for (const op of w.waiting.splice(0)) {
        if (op.nonce !== w.nonce || (op.end !== null && w.time > op.end)) continue;
        w.nonce++;
        w.ran.push({ ...op, success: w.success, block: ++w.block, tx: `0x${"c".repeat(56)}${w.block.toString(16).padStart(8, "0")}` });
      }
    },
    later(seconds: bigint) {
      w.time += seconds;
      w.block += seconds;
      w.waiting = w.waiting.filter((op) => op.end === null || w.time <= op.end);
    },
  };

  function take(raw: Record<string, Hex>): { result: Hex } | { error: { code: number; message: string }; status?: number } {
    const n = (k: string) => BigInt(raw[k]);
    const pmd = raw.paymasterAndData;
    const op: Op = {
      nonce: n("nonce"), fee: n("maxFeePerGas"), tip: n("maxPriorityFeePerGas"), callData: raw.callData,
      end: pmd === "0x" ? null : pmd.length === 54 ? BigInt(`0x${pmd.slice(42)}`) : w.time + 600n,
      hash: getUserOperationHash({
        chainId: CHAIN, entryPointAddress: EP, entryPointVersion: "0.6",
        userOperation: {
          sender: raw.sender, nonce: n("nonce"), initCode: raw.initCode, callData: raw.callData, paymasterAndData: pmd, signature: raw.signature,
          callGasLimit: n("callGasLimit"), verificationGasLimit: n("verificationGasLimit"), preVerificationGas: n("preVerificationGas"), maxFeePerGas: n("maxFeePerGas"), maxPriorityFeePerGas: n("maxPriorityFeePerGas"),
        },
      }),
    };
    w.received.push(op);
    const no = w.guard?.();
    if (no) return { error: no, status: no.status };
    const refuse = (message: string) => ({ error: { code: -32500, message } });
    if (pmd !== "0x" && !w.tank) return refuse("UserOperation reverted with reason: AA33 reverted: Paymaster: tank empty");
    if (op.nonce !== w.nonce) return refuse("UserOperation failed validation with reason: AA25 invalid account nonce");
    if (w.waiting.some((x) => x.hash === op.hash)) return refuse("Already known");
    const other = w.waiting.find((x) => x.nonce === op.nonce);
    if (other && (op.fee < (other.fee * 110n) / 100n || op.tip < (other.tip * 110n) / 100n))
      return refuse("AA25 invalid account nonce: User operation already present in mempool, bump the gas price by minimum 10%");
    w.waiting = [...w.waiting.filter((x) => x !== other), op];
    if (w.quick) w.include();
    if (w.lose > 0) {
      w.lose--;
      throw new TypeError("connection lost");
    }
    return { result: op.hash };
  }

  const nonceAt = (block?: string) => block?.startsWith("0x") && BigInt(block) < w.block ? w.nonce - BigInt(w.ran.filter((x) => x.block > BigInt(block)).length) : w.nonce;

  function answer(method: string, params: any[]): object {
    const receipt = (op: (typeof w.ran)[number]) => ({ blockNumber: hex(op.block), transactionHash: op.tx, status: "0x1", type: "0x2", logs: fuelLog(op.block, op.tx) });
    switch (method) {
      case "eth_sendUserOperation": return take(params[0]);
      case "eth_estimateUserOperationGas": return { result: { preVerificationGas: hex(50_000), verificationGasLimit: hex(100_000), callGasLimit: hex(50_000) } };
      case "eth_getUserOperationReceipt": {
        const op = w.ran.find((x) => x.hash === params[0]);
        return { result: op && !w.forgetful ? { success: op.success, userOpHash: op.hash, entryPoint: EP, nonce: hex(op.nonce), sender: ME, actualGasCost: "0x1", actualGasUsed: "0x1", logs: [], receipt: receipt(op) } : null };
      }
    }
    if (w.deaf) throw new TypeError("no network");
    switch (method) {
      case "eth_chainId": return { result: hex(CHAIN) };
      case "eth_blockNumber": return { result: hex(w.block + 1n) };
      case "eth_getBalance": return { result: hex(w.coin) };
      // One second a block.
      case "eth_getBlockByNumber": return { result: { number: params[0].startsWith("0x") ? params[0] : hex(w.block), timestamp: hex(params[0].startsWith("0x") ? w.time - (w.block - BigInt(params[0])) : w.time), baseFeePerGas: "0x1", transactions: [], hash: `0x${"1".repeat(64)}`, gasLimit: "0x1", gasUsed: "0x1" } };
      case "eth_getTransactionReceipt": {
        const op = w.ran.find((x) => x.tx === params[0]);
        return { result: op ? receipt(op) : null };
      }
      case "eth_call": if (params[0].data.startsWith("0x06fdde03")) return { result: encodeAbiParameters([{ type: "string" }], ["Tether USD"]) };
      return { result: params[0].to.toLowerCase() === EP.toLowerCase() ? word(nonceAt(params[1])) : word(10n ** 18n) };
      case "eth_getLogs": return {
        result: (w.forgetful ? [] : w.ran).filter((x) => x.block >= BigInt(params[0].fromBlock) && x.block <= BigInt(params[0].toBlock)).map((x) => ({
          address: EP, blockNumber: hex(x.block), transactionHash: x.tx, logIndex: "0x0", transactionIndex: "0x0", blockHash: `0x${"1".repeat(64)}`, removed: false,
          topics: encodeEventTopics({ abi: event, eventName: "UserOperationEvent", args: { userOpHash: x.hash, sender: ME, paymaster: PAYMASTER } }),
          data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [x.nonce, x.success, 1n, 1n]),
        })),
      };
    }
    return { error: { code: -32601, message: method } };
  }

  const fuel = parseAbi(["event FuelAdded(address indexed sarraf, uint256 usdtAmount, uint256 celoAmount)", "event FuelFailed(address indexed sarraf, uint256 usdtKept)"]);
  const fuelLog = (block: bigint, tx: Hex) => [{
    address: PAYMASTER, blockNumber: hex(block), transactionHash: tx, logIndex: "0x0", transactionIndex: "0x0", blockHash: `0x${"1".repeat(64)}`, removed: false,
    topics: encodeEventTopics({ abi: fuel, eventName: w.fuelled ? "FuelAdded" : "FuelFailed", args: { sarraf: ME } }),
    data: w.fuelled ? encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 1n]) : word(0n),
  }];

  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const { id, method, params } = JSON.parse(init.body);
    const { status = 200, ...said } = answer(method, params) as { status?: number };
    return { ok: status < 400, status, statusText: "", headers: new Headers({ "content-type": "application/json" }), json: async () => ({ jsonrpc: "2.0", id, ...said }) };
  });
  vi.stubEnv("NEXT_PUBLIC_PAYMASTER_ADDRESS", PAYMASTER);
  vi.stubEnv("NEXT_PUBLIC_BUNDLER_URL", "http://bundler.test");
  vi.stubEnv("NEXT_PUBLIC_RPC_URL", "http://rpc.test");
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", String(CHAIN));
  return w;
}

/** The account as viem's toCoinbaseSmartAccount gives it, as far as send.ts looks. */
export const fakeAccount = (w: { nonce: bigint }, keys: unknown[] = []) => ({
  address: ME,
  type: "smart",
  entryPoint: { address: EP, version: "0.6", abi: [] },
  getAddress: async () => ME,
  getNonce: async (p?: { key?: bigint }) => (keys.push(p?.key), w.nonce),
  getFactoryArgs: async () => ({}),
  isDeployed: async () => true,
  encodeCalls: async (calls: { to: string; data?: string }[]) => `0x${calls.map((c) => c.to.slice(2) + (c.data ?? "0x").slice(2)).join("")}` as Hex,
  getStubSignature: async () => "0x12",
  signUserOperation: async () => "0x1234",
  signTypedData: async () => "0x12",
}) as never;

/** localStorage for one browser. */
export function browserStore() {
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  vi.stubGlobal("localStorage", store);
  return { m, store };
}
