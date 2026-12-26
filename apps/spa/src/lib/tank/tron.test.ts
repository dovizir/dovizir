import { describe, expect, it } from "vitest";
import { toFunctionSelector, type Address } from "viem";
import {
  approveTron,
  CELO_OFT,
  quoteTron,
  QUOTE_OFT,
  QUOTE_SEND,
  SEND,
  sendData,
  sendTron,
  TRON_OFT,
  TRON_USDT,
  type TronWeb,
} from "./tron";

const w = (v: bigint | string) => (typeof v === "string" ? v.replace(/^0x/, "") : v.toString(16)).padStart(64, "0");
const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
/** 20-byte forms: the two real ones are read from Tron mainnet. */
const HEX: Record<string, string> = {
  [TRON_USDT]: "a614f803b6fd780986a42c78ec9c7f77e6ded13c",
  [TRON_OFT]: "3a08f76772e200653bb55c2a92998daca62e0e97",
  owner: "77648e3ce6c0f22f8d9599040a6240c76102e457",
};

/** A wallet whose chain answers like mainnet did on 2026-12-26. */
function wallet(o: { token?: string; peer?: string; allowance?: bigint; max?: bigint } = {}) {
  const sent: { contract: string; fn: string; options: any }[] = [];
  let allowance = o.allowance ?? 0n;
  const reads = (contract: string, fn: string, raw: string): string => {
    if (fn === "token()") return w(o.token ?? HEX[TRON_USDT]!);
    if (fn === "peers(uint32)") return w(o.peer ?? CELO_OFT.toLowerCase());
    if (fn === QUOTE_OFT) {
      const amount = BigInt(`0x${raw.slice(3 * 64, 4 * 64)}`);
      return [0n, o.max ?? 19_000_000_000n, 160n, amount, amount - (amount * 3n) / 10_000n, 0n].map(w).join("");
    }
    if (fn === QUOTE_SEND) return w(911_645n) + w(0n);
    if (fn === "allowance(address,address)") return w(allowance);
    throw new Error(`unexpected read ${contract} ${fn}`);
  };
  const tron: TronWeb = {
    defaultAddress: { base58: "owner", hex: false },
    address: { toHex: (a) => `41${HEX[a]}` },
    transactionBuilder: {
      triggerConstantContract: async (c, fn, options: any) => ({ constant_result: [reads(c, fn, options.rawParameter)] }),
      triggerSmartContract: async (contract, fn, options: any) => {
        sent.push({ contract, fn, options });
        if (fn === "approve(address,uint256)") allowance = BigInt(`0x${options.rawParameter.slice(64)}`);
        return { result: { result: true }, transaction: { txID: `tx${sent.length}` } };
      },
    },
    trx: {
      sign: async (tx) => tx,
      sendRawTransaction: async (tx: any) => ({ result: true, txid: tx.txID }),
      getChainParameters: async () => [{ key: "getEnergyFee", value: 100 }],
      getBalance: async () => 100_000_000,
    },
  };
  return { tron, sent };
}

describe("Tron route", () => {
  it("uses the OFT send selector seen on mainnet", () => {
    expect(toFunctionSelector(`function ${SEND}`)).toBe("0xc7c7f5b3");
  });

  it("encodes a send word for word like a mainnet one (with Celo as destination)", () => {
    // Tron tx 6c59b74c048d834b…, whose destination was Ethereum (30101).
    const real = [
      "80", "697d94", "0", HEX.owner!, "75ad", "949e734f9e45637942340cb1f20924797ab1dccc",
      "15c95bce1d", "15ad78c93e", "e0", "100", "120", "0", "0", "0",
    ];
    // The tuple offset of a (tuple, (uint,uint), address) head is 0x80.
    const data = sendData(
      "0x949e734f9e45637942340cb1f20924797ab1dccc",
      0x15c95bce1dn,
      0x15ad78c93en,
      0x697d94n,
      `0x${HEX.owner}`,
    );
    expect(data).toBe(real.map((x) => w(`0x${x}`)).join(""));
  });

  it("quotes what arrives, the delivery fee and the network fee", async () => {
    const { tron } = wallet();
    const q = await quoteTron(tron, "owner", ACCOUNT, 200_000_000n);
    expect(q.received).toBe(199_940_000n);
    expect(q.nativeFee).toBe(911_645n);
    expect(q.networkFee).toBe(34_500_000n);
  });

  it("refuses another token, another peer, or more than the route carries", async () => {
    await expect(quoteTron(wallet({ token: "1".repeat(40) }).tron, "owner", ACCOUNT, 1_000_000n)).rejects.toMatchObject({ code: "wrong-network" });
    await expect(quoteTron(wallet({ peer: "2".repeat(40) }).tron, "owner", ACCOUNT, 1_000_000n)).rejects.toMatchObject({ code: "wrong-network" });
    await expect(quoteTron(wallet({ max: 5n }).tron, "owner", ACCOUNT, 1_000_000n)).rejects.toMatchObject({ code: "over-limit", max: 5n });
  });

  it("approves exactly the amount, clearing an old allowance first", async () => {
    const { tron, sent } = wallet({ allowance: 7n });
    await approveTron(tron, "owner", 20_000_000n, 0);
    expect(sent.map((s) => BigInt(`0x${s.options.rawParameter.slice(64)}`))).toEqual([0n, 20_000_000n]);
    expect(sent.every((s) => s.contract === TRON_USDT)).toBe(true);
  });

  it("sends to the desk's Celo account with the quoted fee and minimum", async () => {
    const { tron, sent } = wallet();
    const q = await quoteTron(tron, "owner", ACCOUNT, 20_000_000n);
    await expect(sendTron(tron, "owner", ACCOUNT, q)).resolves.toBe("tx1");
    expect(sent[0]).toMatchObject({ contract: TRON_OFT, fn: SEND, options: { callValue: 911_645 } });
    expect(sent[0]!.options.rawParameter).toContain(w(ACCOUNT));
    expect(sent[0]!.options.rawParameter).toContain(w(19_994_000n));
  });
});
