# Issuance fee

A maintainer fee on hawala issuance. The 0.9% redeem fee is unchanged.

## Rules

| Rule | Value | Where |
|---|---|---|
| Free until cumulative network issuance **exceeds** | $10,000,000 | `ReservePool.FEE_ACTIVATION_VOLUME` |
| Rate afterwards (ceiling and initial) | 10 bps | `ProtocolGuard.MAX_ISSUANCE_FEE_BPS` |
| Maintainer | may only lower (to 0), at once, for good | `ProtocolGuard.lowerIssuanceFee` |
| Early adopter: first certified within | 182 days of deployment | `ReservePool.EARLY_WINDOW` |
| and own issuance before activation **exceeds** | $100,000 | `ReservePool.EARLY_VOLUME` |
| Exempt for | 182 days from activation | `ReservePool.EXEMPTION_PERIOD` |

- Activation is a one-way latch set by `issue` itself. No transaction by anyone
  else, no timelock. **The issue that crosses the threshold is free**; the next one,
  even in the same block, pays. Its amount counts toward the sarraf's own $100,000.
- The rate can be lowered before activation too; it can never go back up.
- The sarraf pays, in USDT, from its **free backing** (backing minus outstanding):
  `issue(to, amount)` needs `amount + fee` free and otherwise reverts
  (`ReservePool: free backing below fee`). The recipient gets the full `amount`.
  The fee is `ceil(amount * bps / 10000)`: zero at rate 0, never zero otherwise.
- The fee leaves the pool for the `FeeTreasury` in the same transaction. It is not
  backing (TWAB, floor and withdrawable excess all see the reduced figure) and not
  part of the `InsuranceFund` or its 50/50 books. It is paid out with
  `FeeTreasury.proposeFees` and `execute` after the 7-day public delay.
- The certification floor is not checked at issue time. A fee lowers backing by at
  most 0.1% of an issue, and certification is judged by the next TWAB evaluation,
  as after a redemption.

## What counts as issuance

Only `ReservePool.issue`. It is the only path that creates IOUs in the v1 deploy
(the NoteVault slot is the burn address; in the full stack the vault only moves
existing IOUs).

`migrate` (redeem as my IOU) burns one tranche and mints another 1:1: total supply
is unchanged and every unit was counted when first issued. It is neither charged
nor counted. Charging the accepting sarraf would also let any holder spend that
sarraf's free backing.

## Wash issuance

A sarraf can issue to a member it controls, redeem, redeposit and repeat. Every way
of freeing issuance room again goes through `redeem`, so volume costs the 0.9%
redeem fee (capital is small and could even be flash-borrowed by a contract
sarraf; the per-sarraf cap only limits the size of each cycle).

| Goal | Wash volume | Fees burnt |
|---|---|---|
| Earn the exemption | just over $100,000 | about $900 |
| Trip the $10M switch alone | $10,000,000 | about $90,000 |

- The exemption saves 10 bps for 182 days, so washing for it pays off for any
  sarraf expecting more than about $900,000 of issuance in that window. Treat it as
  cheap to game: it filters out idle desks, not determined ones.
- A third party gains nothing by tripping the switch early and pays $90,000.
- The **maintainer** is different: redeem fees land in the insurance fund, whose
  payouts the maintainer proposes (7-day delay). The maintainer can therefore trip
  the switch at little more than gas. Sarrafs have to watch `IssuanceFeeActivated`
  and the treasury's public proposals.
- Splitting a redemption into dust avoids the 0.9% (it rounds down below 112 base
  units), but reaching these volumes that way would take billions of transactions.
- With the default $100,000 sarraf cap, a sarraf can only exceed $100,000 of its
  own issuance after some redemptions, or with a raised cap. At exactly the cap,
  with no redemption, it does not qualify.

Counting net growth (a high-water mark of outstanding) instead of cumulative volume
would make washing useless; the specification asks for cumulative volume.
