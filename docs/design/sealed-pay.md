# Sealed payments

`SealedPay.sol`: a member pays a @handle, phone number or email without being
told the account behind it. Looking somebody up returns the handle, the sarraf
and a check code, never the address.

## Flow

1. The payer's app looks the handle up and shows it with its sarraf.
2. When the payer confirms an amount, the server makes a **seal**: a hash over
   the chain, the contract, the payer, the token id, the amount, the recipient
   and 32 random bytes. It stores what is inside before it answers.
3. The payer sends the hawala to `SealedPay` with the seal (one transfer).
4. The server sees the payment and opens the seal. The contract pays the sealed
   account in the same transaction, about a second after the payment.

| State | Who can act | What can happen |
|---|---|---|
| First 10 minutes | anyone who knows the contents (the server) | the sealed account is paid; if it refuses, the money returns to the payer |
| First 10 minutes | the server's account | return it early, to the payer |
| After 10 minutes | anyone | return it to the payer; it can no longer be opened |

There is no other destination. The server and the maintainer cannot name one.

## Who pays the gas

The server's account (`opener`, a smart account owned by `SEAL_OPENER_KEY`)
submits the opening through our bundler. The payer's sarraf pays, from its
network-fee tank, through `StepRouter`, as it does for the payment itself. The
account holds no money. Limits, so that neither a payer nor a stolen key can
drain a tank:

- 3 sponsored tries per payment;
- per payer and day, twice the paymaster's daily number of member operations;
- when a tank is empty the maintainer pays at most 20 steps a day per sarraf and
  200 a day for all sarrafs together;
- the server gives each payer 30 seals a day, for 0.10 USDT or more.

The payer's own "Take the money back" is sponsored the same way.

## When something goes wrong

- **The server stops between payment and opening.** The seal is in its database;
  it continues after a restart. If it stays away, the payer's app offers the
  money back after 10 minutes, from the chain alone.
- **The recipient cannot hold more** (recovery words not written down, a cap).
  The server tries the delivery first without sending it and returns the money,
  so the address is not published. The payer is not told before paying, because
  that would reveal something about the recipient's balance.
- **The payer's own account cannot take the money back at that moment**, or the
  protocol is paused. The money waits in the contract until it can.
- **Payments to a sarraf** go directly: a sarraf's address is public. So do
  payments from a sarraf to its own customer.

## Who can still learn an address

- **After paying, anyone technical.** Opening writes the recipient on the public
  chain. The seal protects people from being looked up, not from someone who has
  paid them.
- The recipient can see the payer's account on the chain.
- A sarraf sees its own customers' addresses. The maintainer's server knows all.
- The RPC provider and our bundler see the recipient just before the opening.
- **Shops.** An order carries the shop's address in its call data, so
  `POST /shop/target` gives the address of an account that has opened a shop, and
  of no other, to a signed-in member. Sealing it needs a change in `ShopEscrow`.
- **Toman deals.** The customer's and the representative's calls carry each
  other's address. Sealing them needs a change in `TomanEscrow`.

## What the payer has to trust

The contract cannot know whether a seal was made for the right person. The payer
compares the **check code** with the one on the recipient's Receive screen. That
code comes from the server: one computed from the address would let a payer find
the address. So it catches a wrong or moved handle, but not a dishonest server.
Closing this would need the recipient's QR to carry a commitment to its address
that the payer's phone can check.

The app still warns on a first payment, on a handle that now belongs to another
account and on a handle that looks like a known one. It recognises accounts by a
reference that is different for every payer, so two payers cannot compare notes.

## Cost

Measured with real smart accounts and bundler on a local chain
(`ops/qa/e2e-sealed-pay.mjs`), gas used by the transactions:

| | Gas |
|---|---|
| Before: direct payment | about 248,000 |
| Now: payment to the seal | about 275,000 |
| Now: opening | about 262,000 (279,000 the first time) |
| Now, together | about 538,000 |

## Turning it on

It needs `SealedPay` in the deployment (`StepRouter` learns its address once, at
deploy), and `BUNDLER_URL` and `SEAL_OPENER_KEY` for the indexer. Without them
members cannot pay each other; the app does not fall back to showing addresses.
A lost or stolen key is replaced with `SealedPay.setOpener` (maintainer): a thief
can return payments early and use up the gas limits above, nothing else.
