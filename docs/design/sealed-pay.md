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
payer's own "Take the money back" is sponsored the same way. The account holds
no money.

Whose tank, in this order:

- the payer's own, if it has one that covers the step;
- a certified sarraf that pays somebody: always its own, also when another
  sarraf has added it as a customer;
- the sarraf whose customer the payer is now;
- if the payer has left since, the sarraf whose customer it was when it paid
  (the contract keeps that with the payment);
- for anybody else the steps are not sponsored. The payment can still be
  returned after 10 minutes, by whoever pays the network fee.

Limits:

- 3 tries per payment for the server's account, and 3 for the payer's;
- per payer and day, twice the paymaster's daily number of member operations;
- for payers who are no longer customers of the sarraf, 3 steps a day each and
  20 a day for all of that sarraf's together. For its customers there is no such
  limit;
- a step is charged like an ordinary operation. What a tank holds back for
  account security is never used for it;
- when the rest of a tank does not cover a step the maintainer pays: 20 steps a
  day for the customers of one sarraf, the 20 above for former ones, and 200 a
  day for everybody together. All sarrafs that were never certified count as one
  here;
- if the server's account has CELO in a tank of its own, that pays until the
  paymaster's daily number for one tank is used up, then the above applies;
- these counters are for sealed payments only. Toman deals have their own;
- the server lets each payer make 30 sealed payments a day, of 0.10 USDT or
  more, and hands out at most 100 seals a day. A seal can be paid for 20 minutes
  and counts as a payment that long; if it is not paid, it then counts towards
  the second number only. What is paid later is not opened and comes back.

The server sends up to four steps at a time. New payments go first, two of the
four places are kept for them, and payers take turns. A payment that cannot move
for now is looked at less and less often, at last once a minute.

## When something goes wrong

- **The server stops between payment and opening.** The seal is in its database;
  it continues after a restart. If it stays away, the payer's app offers the
  money back after 10 minutes, from the chain alone.
- **The recipient's account does not take the money.** The server tries the
  delivery first without sending it and returns the money, so the address is not
  published. The payer reads the same sentence for every returned payment: it
  did not arrive, and the money is back. The app gives no reason. A recipient
  who has to write down recovery words is told so on their own home screen.
- **It is refused only while the seal is being opened.** The contract returns
  the money in the same transaction. If the gas that is left does not cover
  that, the whole transaction is undone, the payment goes on waiting, and the
  server returns it in a transaction of its own.
- **The server reads from several nodes, and one is behind.** Everything it
  decides about a payment is read at the block in which it saw the payment. A
  node that does not have that block yet cannot answer, and the server asks
  again.
- **The payer's own account cannot take the money back at that moment**, or the
  protocol is paused. The money waits in the contract until it can.
- **Payments to a sarraf** go directly: a sarraf's address is public. So do
  payments from a sarraf to its own customer.

## Who can still learn an address

- **After paying, anyone technical.** Opening writes the recipient on the public
  chain. The seal protects people from being looked up, not from someone who has
  paid them.
- The recipient can see the payer's account on the chain.
- **Histories keep the two apart.** In a payment made by name, the two people in
  it read each other's @handle and no account. A transfer made straight to an
  account shows no @handle: a member reads "A Dovizir member", a sarraf the
  account it dealt with. So does a payment through a seal this server did not
  make: anybody can make one to an account they know. The server keeps the hash
  of every seal of its own that was delivered, and nothing else about it after 7
  days.
- **A sarraf reading its customer's history** sees no @handle of somebody else's
  customer. It knows its customer's account, and with that the payment can be
  found on the chain. Only the other person's own sarraf and the maintainer see
  both.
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
reference that is different for every payer. The six-digit check code is not: it
is the same for every payer of one recipient, because the recipient's own screen
shows it too.

## Cost

Measured with real smart accounts and bundler on a local chain
(`ops/qa/e2e-sealed-pay.mjs`), gas used by the transactions:

| | Gas |
|---|---|
| Before: direct payment | about 248,000 |
| Now: payment to the seal | about 277,000 |
| Now: opening | about 265,000 (282,000 for a payer's first of the day) |
| Now, together | about 542,000 (559,000) |

The contract gives a delivery 155,000 gas. A Coinbase Smart Wallet needs at most
105,000 of it, measured on a fork of Celo with every account and storage slot
cold (`SealedPay.fork.t.sol`).

## Turning it on

It needs `SealedPay` in the deployment (`StepRouter` learns its address once, at
deploy), and `BUNDLER_URL` and `SEAL_OPENER_KEY` for the indexer. The indexer
compares `SealedPay.opener()` with its own account when it starts, and again
while it runs; if they differ it hands out no seals and says so in its log.
Without all of this members cannot pay each other; the app does not fall back to
showing addresses.
A lost or stolen key is replaced with `SealedPay.setOpener` (maintainer): a thief
can return payments early and use up the gas limits above, nothing else.
