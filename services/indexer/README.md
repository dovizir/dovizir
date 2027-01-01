# @dovizir/indexer

Off-chain indexer for the Dovizir M1 protocol. It syncs the deployed contract
events into SQLite, derives per-Sarraf and per-member state, and serves it over
a small Fastify REST API that the Sarraf desk (`apps/web`) reads.

It is read-only: it never signs or sends a transaction. Everything it exposes is
derived from on-chain events, cross-checked against the contracts' own view
functions (`backingOf`, `outstandingOf`, `twabOf`, `isCertified`).

## Run it

The indexer discovers RPC + addresses from the deployment env file that
`Deploy.s.sol` writes, or from explicit env vars (env wins).

```bash
# 1. spin up a chain + deploy + generate real events
anvil &
cd packages/contracts
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 \
  --unlocked --sender 0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266 --broadcast
RPC_URL=http://127.0.0.1:8545 ./script/demo-loop.sh   # deposit → issue → send → redeem

# 2. run the indexer against it
cd ../../services/indexer
RPC_URL=http://127.0.0.1:8545 \
DEPLOYMENTS_DIR=../../packages/contracts/deployments \
pnpm start          # API on :4000, background sync loop
# or: pnpm sync     # one-shot sync to head, no server (handy for CI/proofs)
```

### Configuration (env)

| var               | default                     | meaning                                             |
| ----------------- | --------------------------- | --------------------------------------------------- |
| `RPC_URL`         | `http://127.0.0.1:8545`     | JSON-RPC endpoint                                   |
| `CHAIN_ID`        | read from RPC               | selects `deployments/<id>.env`                      |
| `DEPLOYMENTS_DIR` | `<repo>/deployments`        | where the `<chainId>.env` address file lives        |
| `*_ADDRESS`       | from the env file           | override any contract address (e.g. `RESERVE_POOL_ADDRESS`) |
| `START_BLOCK`     | `0`                         | first block to index                               |
| `REORG_DEPTH`     | `12`                        | blocks re-scanned every poll (shallow-reorg safety) |
| `POLL_INTERVAL_MS`| `2000`                      | sync poll cadence                                  |
| `PAGE_SIZE`       | `5000`                      | `getLogs` window                                   |
| `DB_PATH`         | `services/indexer/indexer.db` | SQLite file                                       |
| `PORT`            | `4000`                      | API port                                           |
| `DIRECTORY_PEPPER` | unset                      | keys phone/email hashes; unset = phone/email off |
| `DIRECTORY_ADMIN_TOKEN` | unset                 | operator registration of a phone/email             |
| `TOMAN_DATA_KEY` | unset                        | 32 bytes (64 hex or base64): encrypts checked names and shared cards (AES-256-GCM); unset = those refused |
| `SARRAF_REQUEST_KEY` | unset                    | 32 bytes (64 hex or base64): encrypts `/ask` form entries; unset = submissions refused |
| `SARRAF_REQUESTS_DB` | `sarraf-requests.db` next to `DB_PATH` | the form's own SQLite file; never back it up (entries are deleted after 90 days) |

## Sync model

- `getLogs` per contract for the SDK's event ABIs, decoded and written to the
  `events` table keyed by `(tx_hash, log_index)` — re-syncs are **idempotent**.
- A `meta.lastBlock` cursor tracks progress. Each poll rewinds the cursor by
  `REORG_DEPTH`, deletes that tail, and re-reads it, so a shallow reorg
  self-heals without a full resync.
- Block timestamps are resolved and cached per block (needed for the TWAB).

## Derived state

All derivation lives in `src/derive.ts` as **pure functions** over the decoded
event list — no chain, no DB — which is exactly what the Vitest suite exercises
with synthetic fixtures (`pnpm test`, no live chain required).

- **Supply** — one number per tranche, equal to the USDT the pool holds for it:
  `Σ Deposited − Σ IssuanceFeeCharged.fee − Σ Redeemed`, migrations aware.
  `held` is the sarraf's own balance, `withCustomers = supply − held`.
- **TWAB** — trailing-7d time-weighted average supply, integral-matched to
  `SarrafRegistry` (a constant balance held across the window returns exactly
  that balance). The reference clock is the later of wall-clock and the latest
  block time, so a time-warped dev chain reads the same TWAB the contract does.
- **Certification bands** — the 100/90 hysteresis: `certified` at
  `twab ≥ floor`, `at-risk` in `[0.9·floor, floor)`, `below-floor` under that.
  `floor` is a fixed amount (5,000 USDT unless `FloorChanged` moved it; a rise
  reaches newcomers after 30 days and certified desks after 60). `live` mirrors
  `SarrafRegistry.isLive`, including suspension; `suspension` (`from`,
  `reason`) is served while one is announced or in force. The authoritative on-chain
  `Certified`/`Decertified` status is served alongside as `certifiedOnChain`.
- **Yardstick P&L** (act-2 data) — per-sarraf deposit/sent/returned/redemption volume,
  fees generated, the 50/50 fund split, and a spread proxy (effective bps).
- **Members** — membership + sponsor from the registry events, IOU balances
  netted from `TransferSingle`, and per-member tx history.

## Offline-notes pending-serials feed

For notes spent offline before on-chain settlement, an online seller can check a
note's serial before accepting it:

- `POST /serials { serial, payload }` — record a spend transcript as `pending`.
- `GET /serials/pending` — the open feed.
- `GET /serials/:serial` — `pending` | `spent` | `unknown`.
- When the matching `NoteReconciled` / `DoubleSpendConvicted` event is indexed,
  the serial flips to `spent` with its `outcome` (`reconciled` | `convicted`).

## API

**Privacy rule:** members and shops never see addresses or transaction hashes. Only a person's sarraf and the
maintainer do. The chain stays public; this governs what the service hands out. "Session" = the read token from
`POST /session`.

| method | path                 | returns                                                    |
| ------ | -------------------- | ---------------------------------------------------------- |
| GET    | `/health`            | liveness, chainId, last synced block, event count          |
| GET    | `/stats`             | network totals (supply, fees, counts, floor) |
| GET    | `/snapshot`          | stats + every certified sarraf's book (uncertified ones only to themselves and the maintainer); member lists only to that desk or the maintainer |
| GET    | `/sarraf/:addr`      | supply, held, with customers, cert, TWAB, member count, P&L (`members`: same rule) |
| GET    | `/sarraf/:addr/pnl`  | act-2 yardstick P&L only                                   |
| GET    | `/member/:addr[/activity]` | session: balances, history. A member reads the other side by name only; its sarraf and the maintainer get addresses and hashes |
| GET    | `/members/:addr/shop` | session: the member, its sarraf or the maintainer         |
| GET    | `/directory/me`      | session: own @handle                                       |
| POST   | `/directory/handle`  | claim / release / revoke, signed by the wallet (`HandleAction`). Revoke: the account's sarraf, or the maintainer. 409 `reserved` for names that read as Dovizir or its staff; 429 `too-many` (3 in a year), `too-many-today` |
| GET    | `/directory/handle/:handle` | the maintainer's session: whose it is, for a revoke  |
| POST   | `/directory/token`   | session: a 15-minute opaque pay target                     |
| POST   | `/directory/resolve` | session of a member or sarraf, rate-limited per account and IP: `{q}` = @handle, ~token, sarraf slug, phone or email |
| POST   | `/directory/register` | phone/email of a member, by its certified sarraf (session); an entry of another sarraf or its member is refused. The operator token may correct any entry |
| GET    | `/admin/sarrafs`     | certified sarrafs; with the maintainer's session all of them (`all: true`) and their business approvals |
| POST   | `/members/join`      | a signed join request; for an uncertified sarraf with the account's `consent` (the registry checks it). Deleted when the sarraf adds or dismisses the account, or after 30 days |
| GET    | `/sarraf-slug/:slug` | the sarraf behind an invite link                           |
| POST   | `/sarraf-requests`   | public `/ask` form: `{city, sarrafName, sarrafContact?, visitorContact?, mayTellSarraf?}`; rate-limited, encrypted, deleted after 90 days |
| GET    | `/admin/sarraf-requests` | maintainer session: the list; `POST …/:id/contacted {contacted}` marks, `DELETE …/:id` deletes |
| GET    | `/serials/pending`   | pending offline-note serials (notes are off by default)    |
| GET    | `/serials/:serial`   | serial status                                              |
| POST   | `/serials`           | submit a spend transcript                                  |

**Handles are only in this database** (they are not on chain): back it up, and never delete it to resync.

**Never-certified sarrafs.** Anybody can become a sarraf, so until one has been certified once, it and its members
share small limits of their own: lookups by handle, phone or email and new handles (`NEWCOMER_LOOKUPS`,
`HANDLE_CLAIMS` in `src/directory.ts`), recovery messages and open recovery requests (`NEWCOMER_SHARE` in
`src/recovery-routes.ts`). What others rely on takes a sarraf that is certified now: registering a phone or email,
checking a name (`POST /toman/names`), and any new toman deal of its members (`sarraf-not-certified`).

All amounts are 6-decimal integer strings (mock USDT / IOU), matching the SDK.

## Tests

```bash
pnpm test        # Vitest — pure derivation logic on synthetic fixtures
```

The fixtures reproduce `demo-loop.sh` at scale, so the suite pins the same
numbers the live loop produces: supply `999600e6`, of which `999000e6` held by the
sarraf; redeem fee `3.60 mUSDT` split `1.80 / 1.80`.
No live chain is needed. (An e2e-against-anvil check is done manually via
`pnpm sync` + the endpoints above; it is not part of the unit suite.)
