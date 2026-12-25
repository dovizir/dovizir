# Security Policy

## Status
Dovizir v1 is **unaudited**. Mainnet launches as a **guarded launch** with a bounded pause the maintainer controls. **There is no per-wallet and no per-sarraf limit:** wallet balances and a sarraf's issuance (bounded only by its backing) are unlimited unless the maintainer sets a cap in `ProtocolGuard`. Account-takeover protections (outflow limits, a delay for new recipients, stronger recovery) are not built yet. Please treat it as early software.

## Reporting a vulnerability
- **Email:** security@dovizir.com. Include what you found, how to reproduce it, and the impact you expect.
- **Please don't** open a public issue, exploit a bug beyond what is needed to show it, or touch funds that aren't yours.
- **We aim to** acknowledge within 72 hours, agree a fix timeline with you, and publish the fix and an advisory once users are safe.

## Scope
- The v1 contracts in `packages/contracts/src/`: `ProtocolGuard`, `HandleRegistry`, `RecoveryModule`, `DovizirPaymaster`, `FeeTreasury`, and the v1 hooks in `IouToken` and `ReservePool`.
- The app's signing paths:
  - passkey accounts and device linking (`apps/spa/src/lib/embedded/`);
  - sponsored operations (`packages/sdk/src/sponsor.ts`);
  - join and desk-access signatures (`packages/sdk/src/members.ts`, `services/indexer/src/members.ts`).
- The live deployment listed in `packages/contracts/deployments/`.

## Rewards
**Dovizir has no capital and makes no monetary commitment for reports.** What we offer:
- public credit in the advisory and in `SECURITY-THANKS.md`, if you want it;
- a direct line to the maintainers.

If funding exists later, a paid bounty will be announced here. Until then, none is promised.

## Safe harbour
We won't pursue or support legal action against good-faith research that follows this policy, stays within scope, and avoids harm to users and their funds.
