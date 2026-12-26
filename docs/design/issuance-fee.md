# Issuance fee

A maintainer fee on hawala issuance, which happens at `deposit`. The 0.9% redeem fee is unchanged.

## Rules

| Rule | Value | Where |
|---|---|---|
| Free until cumulative network issuance **exceeds** | $10,000,000 | `ReservePool.FEE_ACTIVATION_VOLUME` |
| Rate afterwards (ceiling and initial) | 10 bps | `ProtocolGuard.MAX_ISSUANCE_FEE_BPS` |
| Maintainer | may only lower (to 0), at once, for good | `ProtocolGuard.lowerIssuanceFee` |
| Early adopter: first certified within | 182 days of deployment | `ReservePool.EARLY_WINDOW` |
| and own deposits before activation **exceed** | $100,000 | `ReservePool.EARLY_VOLUME` |
| Exempt for | 182 days from activation | `ReservePool.EXEMPTION_PERIOD` |

- Activation is a one-way latch set by `deposit` itself. No transaction by anyone
  else, no timelock. **The deposit that crosses the threshold is free**; the next
  one, even in the same block, pays. Its amount counts toward the sarraf's own
  $100,000.
- The rate can be lowered before activation too; it can never go back up.
- The fee comes out of the USDT paid in: `deposit(amount)` mints `amount - fee`
  hawala to the depositor and sends `fee` to the `FeeTreasury` in the same
  transaction. The fee is `ceil(amount * bps / 10000)`: zero at rate 0, never zero
  otherwise; a deposit that would mint nothing reverts.
- Only the net amount is supply (TWAB, floor and totals see the net figure) and
  only the net amount counts as volume. The fee is not part of the
  `InsuranceFund` or its 50/50 books. It is paid out with
  `FeeTreasury.proposeFees` and `execute` after the 7-day public delay.
- `Deposited(sarraf, amount)` carries the gross amount;
  `IssuanceFeeCharged(sarraf, amount, fee)` precedes it.

## What counts as issuance

Only `ReservePool.deposit`, the only path that creates hawala in the v1 deploy
(the NoteVault slot is the burn address; in the full stack the vault only moves
existing hawala). Any address can deposit, certified or not. `issue(to, amount)`
moves hawala the sarraf already holds and is neither charged nor counted.

`migrate` (redeem as my IOU) burns one tranche and mints another 1:1: total supply
is unchanged and every unit was counted when first deposited. It is neither
charged nor counted.

## Wash issuance

Anyone can deposit, redeem and deposit again. Volume costs the 0.9% redeem fee.
A sarraf redeeming its own tranche waits 24 h after its last deposit; a certified
sarraf can instead redeem through a member it controls, at once.

| Goal | Wash volume | Fees burnt |
|---|---|---|
| Earn the exemption | just over $100,000 | about $900 |
| Trip the $10M switch alone | $10,000,000 | about $90,000 |

- Depositing $100,000 and simply holding it also earns the volume, at no cost but
  the capital; the exemption filters out idle desks, not determined ones.
- A third party gains nothing by tripping the switch early and pays $90,000 (or
  parks $10M).
- The **maintainer** is different: redeem fees land in the insurance fund, whose
  payouts the maintainer proposes (7-day delay). The maintainer can therefore trip
  the switch at little more than gas. Sarrafs have to watch `IssuanceFeeActivated`
  and the treasury's public proposals.
- Splitting a redemption into dust avoids the 0.9% (it rounds down below 112 base
  units), but reaching these volumes that way would take billions of transactions.
- With a sarraf cap set, a sarraf can only deposit past it after redemptions.

Counting net growth (a high-water mark of supply) instead of cumulative volume
would make washing useless; the specification asks for cumulative volume.
