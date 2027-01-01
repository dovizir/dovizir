# Dovizir

**IOU-first stablecoin protocol & wallet** — runs on **Celo**, backed by Tether's own USDT.

> ⚠️ Security: unaudited, immutable contracts. No balance, sarraf or total limits by default; a pause lasts at most 72 h and cannot fix a bug; Tether can freeze the reserve. See `SECURITY.md`.

## Account recovery
One Recovery page lists every way back into an account, each with its state and risk: a spare device, twelve recovery words, the sarraf, Dovizir by phone and email (opt-in), and for sarraf desks a hardware wallet. An account without recovery words holds less than 1,000 hawala (enforced on chain). See `SECURITY.md`, "Account recovery".

## Money model
There is no backing separate from hawala, and no hawala without an owner. A sarraf's `deposit(x)` USDT mints `x` of its own hawala (tranche) to the sarraf; each tranche's supply always equals the USDT held for it, as one number. A sarraf is certified while its own hawala averages at least a fixed minimum over 7 days (5,000 USDT; the maintainer may change it, at most 50,000, a rise only with 30 days' notice for new sarrafs and 60 for certified ones), whatever other sarrafs hold, and while its business is approved (by a separate approver address, after a check outside the chain; a withdrawal takes 7 days). The sarraf gives its hawala to its own members. Adding a member records, in the same step, what the sarraf checked about it: the person, or also the shop; there is no membership without that. Before it is certified, or while it holds less than 90% of the minimum, it can add only accounts that sign their consent, and only with some USDT deposited and a minimum network-fee balance; returned hawala stays with it, to give out again or redeem. Anyone holding hawala can move it, 1:1 and free, to any certified sarraf that accepts customers, at any time the system is not paused. The move ends the old membership; the new sarraf approves the account before it becomes its member. The maintainer can suspend a sarraf after 7 days' public notice: it then cannot add members, hand out hawala, recover accounts or take customers in, and nothing its members or holders do is blocked. USDT comes back only by redeeming hawala you hold, and a sarraf redeems its own at the earliest 24 h after its last deposit. The redeem fee (0.2% at first, at most 0.5%, a rise only with 30 days' notice) goes to running costs; there is no insurance fund.

## Layout
- `packages/contracts/`: Solidity (Foundry), the v1 contracts and `DeployV1`.
- `packages/acceptance/`: the acceptance suite the contracts must pass.
- `packages/sdk/`: TypeScript client (ABIs, typed data, helpers).
- `packages/notes/`: offline-note library (not part of v1).
- `services/indexer/`: event sync and REST API (Fastify, SQLite).
- `apps/spa/`: the app (Vite, React, PWA): customer, sarraf desk and maintainer console.
- `ops/prod/`: production runbook and scripts; `ops/qa/`: staging stack.

## Quick start
```bash
git submodule update --init          # forge-std
pnpm install --frozen-lockfile
(cd packages/notes && npm run build)

(cd packages/contracts && forge test)
(cd services/indexer && npx vitest run)
(cd apps/spa && npx vitest run && npm run check && npx vite)
# every recovery path in a browser, against a local anvil stack (see ops/qa/e2e-recovery.mjs)
```

## Going live
`ops/prod/README.md` is the runbook. Its launch checklist (section 5) is the go/no-go list.

# Chain
**Celo** mainnet (chainId 42220) in production. The backing token is Tether's own USDT on Celo; Celo has a direct route to Tron through Tether's USDT0 Legacy Mesh. Rehearsals use a local Celo fork (`ops/qa/celo-fork-rehearsal.sh`) or Celo Sepolia (11142220). Staging runs on the qa anvil (31337). Customers never need gas: every write is sponsored, paid from their sarraf's tank (topped up with USDT). See `ops/prod/README.md`.

# Docs
See docs/ for protocol stories (US-001..US-016, US-P12) and consumer US-Cxx packs.

#License
Business Source License 1.1 — see `LICENSE`, and the Licence section below.

## Licence

Dovizir is released under the **Business Source License 1.1** (see `LICENSE`).

It is **source available, not OSI open source**. Concretely:

- You may read, audit, copy, modify, and self-host it.
- **A sarraf, merchant, or end user may run an instance for their own
  business** — holding their own funds, serving their own customers.
- You may **not** offer Dovizir, or a derivative, to third parties as a hosted,
  managed, or embedded service.
- On **2030-08-17** it converts automatically to **GPL-2.0-or-later**.

Auditability is the point: the trust model depends on anyone being able to
verify what the contracts do, and BUSL preserves that in full.
