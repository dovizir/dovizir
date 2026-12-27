/**
 * Online shopping with buyer protection (ShopEscrow) is on when the deployment
 * has the contract's address. Off: no route, link, nav item or help article.
 */
export const SHOP_ESCROW_ADDRESS = (
  /^0x[0-9a-fA-F]{40}$/.test(process.env.NEXT_PUBLIC_SHOP_ESCROW_ADDRESS ?? "")
    ? process.env.NEXT_PUBLIC_SHOP_ESCROW_ADDRESS
    : "0x0000000000000000000000000000000000000000"
) as `0x${string}`;

export const SHOP_ESCROW = BigInt(SHOP_ESCROW_ADDRESS) !== 0n;
