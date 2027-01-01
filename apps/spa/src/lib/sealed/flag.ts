/**
 * Paying a @handle without being told its address (SealedPay). Without the
 * contract's address only accounts this phone may know can be paid: a sarraf,
 * or (on the desk) one's own customer.
 */
export const SEALED_PAY_ADDRESS = (
  /^0x[0-9a-fA-F]{40}$/.test(process.env.NEXT_PUBLIC_SEALED_PAY_ADDRESS ?? "")
    ? process.env.NEXT_PUBLIC_SEALED_PAY_ADDRESS
    : "0x0000000000000000000000000000000000000000"
) as `0x${string}`;

export const SEALED_PAY = BigInt(SEALED_PAY_ADDRESS) !== 0n;
