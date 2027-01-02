# Online shopping escrow

`ShopEscrow.sol`: a buyer's hawala is held until the goods arrive. No fee.

## Flow

| Step | Who | Deadline | If nothing happens (`settle`, anyone) |
|---|---|---|---|
| Pay (one hawala transfer carrying the order) | buyer | | |
| Accept | shop | 24 h | refund |
| Cancel | buyer | until accepted | |
| Ship, with a tracking hash | shop | its stated days, 1 to 7 | refund |
| Record delivery | shop | 30 days | to the sarraf |
| Confirm (pays the shop at once) | buyer | any time before closed | |
| Report a problem / not received | buyer | until 7 days after delivery | shop paid |
| Answer: full refund, part, or reject | shop | 3 days | to the sarraf (after 10 days, or by the buyer after 3) |
| Accept or dispute the answer | buyer | 7 days | the answer stands |
| Decide | the shop's sarraf | 7 days | the maintainer may decide |
| Appeal | buyer or shop | 3 days | the ruling stands |
| Decide the appeal | maintainer | 30 days | the sarraf's ruling stands |

A dispute nobody ever rules on (7 + 30 days) refunds the buyer. The shop may
give a full refund at any time before the order closes. The sarraf is the one
the shop had when the order was paid; a decertified or suspended sarraf, or one
that is a party to the order, cannot judge, and its shops take no new payments.

## The buyer can always act

A report, dispute or appeal is sponsored even if the buyer's sarraf removed the
buyer, emptied its network-fee balance or used up the day's quota: the paymaster
charges the judging sarraf (locked CELO included), else the maintainer. Only the
buyer of an order in the matching state, one call at a time, 2 tries per order
and step, 20 a day per judging sarraf. A sarraf that fills its own 20 a day with
fake orders can still crowd a buyer out; the buyer can then send the call paying
the network fee, or ask the maintainer to suspend the sarraf.

## Money

- The escrow is on the IouToken's holding-gate exempt list, set once at deploy,
  and the ProtocolGuard's wallet cap does not apply to it or to what it pays out.
- A wallet without recovery words holds under 1,000. A shop cannot accept an
  order that could take it to 1,000 or more without them.
- A payout the recipient cannot take (that rule, or a pause) is booked in
  `owed` and claimed later with `claim`, in parts if need be. It never goes to the other side.

## Registry and privacy

A certified sarraf registers its own member as a shop (`setShop`). On chain this
marks the address as a shop. What was bought, the delivery address, tracking and
evidence stay with the indexer; only salted hashes are on chain. They are shown
to the order's buyer, shop, sarraf and the maintainer.

## Not there yet

- No keeper: after a deadline someone (usually the party who gains) taps
  "apply it now".
- No push notifications for order steps.
- No proof of delivery: the shop records it, the buyer can say "not received".
- The shop's answer and appeal are not protected this way.
