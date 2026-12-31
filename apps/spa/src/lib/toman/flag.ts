/**
 * Toman through representatives (TomanEscrow) is on when the deployment has the
 * escrow's address. Off: no route, link or nav item.
 */
export const TOMAN_ESCROW_ADDRESS = (
  /^0x[0-9a-fA-F]{40}$/.test(process.env.NEXT_PUBLIC_TOMAN_ESCROW_ADDRESS ?? "")
    ? process.env.NEXT_PUBLIC_TOMAN_ESCROW_ADDRESS
    : "0x0000000000000000000000000000000000000000"
) as `0x${string}`;

export const TOMAN = BigInt(TOMAN_ESCROW_ADDRESS) !== 0n;
