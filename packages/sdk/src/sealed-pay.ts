/**
 * Sealed payments (SealedPay.sol): paying a handle without being told its
 * address. The server makes a seal over the recipient and a random salt; the
 * payer sends hawala to the contract with that seal; the server opens it and
 * the contract pays the sealed account, or the payer gets the money back.
 */
import { encodeAbiParameters, encodeFunctionData, keccak256, toBytes, type Address, type Hex } from "viem";
import { iouTokenAbi, sealedPayAbi } from "./abi";

export const SEAL_TYPE =
  "DovizirSeal(uint256 chainId,address contract,address payer,uint256 id,uint256 amount,address to,bytes32 salt)";
export const SEAL_TYPEHASH = keccak256(toBytes(SEAL_TYPE));
/** SealedPay.REFUND_AFTER, seconds. */
export const SEAL_REFUND_AFTER_SECONDS = 600;
/** Smallest sealed payment (0.10, 6 decimals). A payment shows its recipient on
 *  the public chain afterwards, so it should cost something. The server's rule. */
export const MIN_SEALED_AMOUNT = 100_000n;
/** SealedPay.stateOf values that are not a time. */
export const SEAL_DELIVERED = 1n;
export const SEAL_RETURNED = 2n;

export interface SealedPayment {
  payer: Address;
  /** Tranche id (the issuing sarraf as a uint). */
  id: bigint;
  amount: bigint;
}

/** SealedPay.sealOf. Only the server knows `to` and `salt`. */
export function sealOf(chainId: number, contract: Address, p: SealedPayment & { to: Address; salt: Hex }): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "address" },
        { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" },
      ],
      [SEAL_TYPEHASH, BigInt(chainId), contract, p.payer, p.id, p.amount, p.to, p.salt],
    ),
  );
}

/** SealedPay.keyOf: where the contract keeps the payment. */
export function sealKeyOf(p: SealedPayment, seal: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }],
      [p.payer, p.id, p.amount, seal],
    ),
  );
}

/** The payer's one call (to the hawala token). */
export function sealedPayData(contract: Address, p: SealedPayment, seal: Hex): Hex {
  return encodeFunctionData({ abi: iouTokenAbi, functionName: "safeTransferFrom", args: [p.payer, contract, p.id, p.amount, seal] });
}

export function openSealData(p: SealedPayment & { to: Address; salt: Hex }): Hex {
  return encodeFunctionData({ abi: sealedPayAbi, functionName: "open", args: [p.payer, p.id, p.amount, p.to, p.salt] });
}

/** Taking a payment back: the payer (or anyone) once it is due. */
export function refundSealData(p: SealedPayment, seal: Hex): Hex {
  return encodeFunctionData({ abi: sealedPayAbi, functionName: "refund", args: [p.payer, p.id, p.amount, seal] });
}
