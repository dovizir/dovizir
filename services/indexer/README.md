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
| `TOMAN_DATA_KEY` | unset                        | 32 bytes (64 hex or base64): encrypts checked names, shared cards and business details (AES-256-GCM); unset = those refused |
| `SARRAF_REQUEST_KEY` | unset                    | 32 bytes (64 hex or base64): encrypts `/ask` form entries; unset = submissions refused |
| `SARRAF_REQUESTS_DB` | `sarraf-requests.db` next to `DB_PATH` | the form's own SQLite file; never back it up (entries are deleted after 90 days) |
| `MAINTAINER_COLLECTOR_TOKEN` | unset            | the evidence collector's token, 32 characters or more: it reads the open business checks with the details of those sarrafs, and adds evidence to them; unset = no collector |
| `MAINTAINER_DAILY_HOUR_UTC` | `6`               | hour of the maintainer app's daily summary         |
| `APP_URL`, `BUNDLER_URL` | unset                | also watched by the maintainer app's health decisions |
| `MIN_PAYMASTER`, `MIN_EXECUTOR`, `MIN_UTILITY`, `MIN_KEEPER`, `MAX_LAG` | as `ops/prod/health.mjs` (keeper: 1 CELO) | when it opens a gas or health decision |

## Maintainer app

`src/maintainer.ts` watches the indexed events and a few live reads and keeps a list of decisions for the person who
maintains Dovizir. It holds no key, sends no transaction and serves no calldata.

| route | who |
| --- | --- |
| `GET /maintainer/decisions?state=open\|closed` | read session of `ProtocolGuard.maintainer()` (all) or `SarrafRegistry.businessApprover()` (business checks only) |
| `GET /maintainer/decisions?state=open` | the evidence collector's token (`Authorization: Bearer …`): business checks only |
| `POST /maintainer/decisions/:id/ack` | the one who decides that kind; stops its alerts, closes nothing |
| `POST /maintainer/decisions/:id/evidence` | the collector's token: adds evidence to an open business check; a check sent again replaces its earlier result |

| kind | opens | closes |
| --- | --- | --- |
| `business-check` | an unapproved sarraf with 1 USDT or more in the pool (`MIN_CHECK_BACKING`) sends its business details, or one that sent none backs the certification minimum | approved or suspended; sent details: changed (the new ones open their own) or deleted; none sent: below 90% of the minimum |
| `business-recheck` | an approval is a year old, or the sarraf has business details, or has deleted them, in a version the approver did not have on the screen when approving (`businessChanges` in `src/business-details.ts`) | approved again or withdrawn, or the details changed once more |
| `order-appeal` | a shop order is appealed, or its sarraf cannot or did not judge; urgent in the last 3 days | the order is closed on chain |
| `cost-claim` | a filed claim can be paid, or was voted down | paid or withdrawn; voted down: after 30 days |
| `gas-low` | under the minimum or 7 days of use; urgent under a quarter or 2 days | a quarter above the line |
| `suspicious` | `findSuspicious` in `src/maintainer-rules.ts`, if that file is there | the pattern is over **and** somebody acknowledged it. Alerts start again when it returns, doubles, or takes half of what was left |
| `health` | `chain`, `sync`, `rules`, `app` or `bundler` fails for 3 minutes, or the last alert reached no device (`alerts`) | it works again |

A rule that cannot read what it needs leaves its decisions as they are. The watch rules also need `JudgeRefused` of
TomanEscrow, which the sync does not index: `src/maintainer-refusals.ts` reads the last 31 days of it, 5,000 blocks at a
time and 20 such ranges a pass, and keeps it in SQLite. Until that has caught up (about 15 minutes on the first start
on Celo) no `suspicious` decision closes.

Every 30 seconds at most, the rules read the log without hawala transfers, and gas events of the last 8 days only. They
sort it by sarraf once (`src/sarraf-logs.ts`). A sarraf that never had 1 USDT in the pool and is unknown to the registry
opens no business check; `GET /admin/sarrafs` counts it (`small`) instead of listing it.

Evidence is text from strangers' web pages. It is kept as plain text with a length limit and never interpreted: the
recommendation is a separate field of the request.

Alerts need web push (`PUSH_SECRETS_FILE`) and a device signed up by that account: urgent at once, then every 10 minutes
until acknowledged, 12 times at most; the rest in one daily summary. A push says only `maintainer-urgent` or
`maintainer-daily`. Run one indexer per database: two would both send.

## Sync model

- `getLogs` per contract for the SDK's event ABIs, decoded and written to the
  `events` table keyed by `(tx_hash, log_index)` — re-syncs are **idempotent**.
- A `meta.lastBlock` cursor tracks progress. Each poll rewinds the cursor by
  `REORG_DEPTH`, deletes that tail, and re-reads it, so a shallow reorg
  self-heals without a full resync.
- A range the RPC refuses (providers cap the results of one `getLogs`) is halved
  until it fits. IouToken approvals are not indexed.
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
| POST   | `/directory/register` | phone/email of a member, by its certified sarraf (session); an entry of another sarraf or its member is refused. Rate-limited per sarraf, refusals included (`REGISTRATIONS` in `src/directory.ts`). The operator token may correct any entry |
| GET    | `/admin/sarrafs`     | certified sarrafs; with the maintainer's session all of them (`all: true`) and their business approvals |
| POST   | `/business-details`  | a sarraf sets or deletes the details of its business, signed (`BusinessDetails`); 10 changes a day |
| POST   | `/business-details/request` | what has to change, signed by the business approver, or by the maintainer while nobody is named (`BusinessChangeRequest`) |
| POST   | `/business-details/seen` | session of whoever decides: the version on the screen an approval is signed from; an approval answers that version only |
| GET    | `/business-details/:sarraf` | session of that sarraf; of the maintainer or the business approver (with every version); or the evidence collector's token while a check of that sarraf is open |
| POST   | `/members/join`      | a signed join request; for an uncertified sarraf with the account's `consent` (the registry checks it). Deleted when the sarraf adds or dismisses the account, or after 30 days. 429 past 10 an hour per IP; 503 while 200 wait for that sarraf (or 20,000 in all, unless that sarraf has deposited) |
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
