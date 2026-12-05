# Dovizir v1 — production runbook (Celo mainnet)

Production is **Celo mainnet (chain 42220)**:
- the backing token is Tether's own USDT on Celo (`0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e`, 6 decimals);
- Celo is on Tether's USDT0 Legacy Mesh, with a **direct route to Tron** at 0.03% plus about $8.50 per send (max about 35k USDT per send in 2026-12). Sarrafs use it to refill a USDT‑TRC20 float.

The ERC-4337 EntryPoint v0.6 and Coinbase Smart Wallet v1.1 are deployed on Celo at the same addresses as everywhere else, with byte-identical code.

Staging is the qa stack (`ops/qa/`, chain 31337 carrying that same bytecode). The whole production deploy is rehearsed against a local fork of Celo with `ops/qa/celo-fork-rehearsal.sh`, which uses real USDT, the real 200 gwei fee market and our bundler, and ends with a sponsored first op from a zero-balance account. These steps need the maintainer: keys, CELO and root access are not
available to automation.

## 0. What you need
| Item | Notes |
|---|---|
| Deployer wallet (Ledger or `cast wallet import deployer`) | ≥ 5 CELO; used once (the deploy is about 11M gas, about 2.2 CELO at 200 gwei) |
| Maintainer wallet (Ledger / Safe) | owns caps, pause, paymaster funds, treasury payouts; ≠ deployer |
| Paid Celo RPC with `debug_traceCall` | for Alto safe mode + the indexer (forno.celo.org works for reads, not tracing) |
| Bundler executor key (hot, on the server) | about 50 CELO; refilled when monitoring alerts |
| CELO for the paymaster | 100 stake + about 2,000 deposit to start. An op costs about 0.05 CELO (0.1 for a first op that creates the account), so this covers about 40k ops, about $90 at CELO $0.045 |

## 1. Deploy contracts
```bash
RPC_URL=https://<celo-rpc> MAINTAINER=0x<maintainer> DEPLOYER="--ledger" \
ETHERSCAN_API_KEY=<celoscan> ops/prod/deploy-mainnet.sh
```
The script runs preflight checks (EntryPoint, factory, Tether: 6 decimals; maintainer ≠ deployer; balance), a simulation against live state and a typed confirmation. It then broadcasts and runs `verify-deployment.mjs`. Afterwards, sign the two maintainer commands it prints (stake + deposit), re-run the verifier until **ALL CHECKS PASSED**, and commit `packages/contracts/deployments/42220.{json,env}`.

The paymaster's fee caps are **immutable** and chosen per chain by `DeployV1`. On Celo: max fee 1,000 gwei (5× today's 200 gwei base fee), tip 1 gwei, at most 3 CELO prefund per op. If Celo governance ever raised the base fee above 1,000 gwei, a new paymaster would have to be deployed. The verifier checks the caps against the live base fee.

Rehearse first. Run `ops/qa/celo-fork-rehearsal.sh`, a local fork that takes no keys. Then, optionally, rehearse on Celo Sepolia (`RPC_URL` on 11142220; set `USDT` to a 6-dp test token).

## 2. Bundler (Alto) on the server
Use the same Alto as qa (`~/dovizir-qa/alto`), started like `ops/qa/stack.sh bundler` but with:
```
--entrypoints 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789 --rpc-url <celo-rpc>
--executor-private-keys <executor> --utility-private-key <utility>
--safe-mode true --port 4338
```
Keep the executor and utility keys in a mode-600 env file, never in the repo.

## 3. Indexer + app
- Indexer: `services/indexer` with `CHAIN_ID=42220 RPC_URL=<celo-rpc> DEPLOYMENTS_DIR=packages/contracts/deployments DB_PATH=<data>/indexer.db`.
- App: `apps/spa` built with the `42220.env` values, plus:
  - `NEXT_PUBLIC_CHAIN_ID=42220`
  - `NEXT_PUBLIC_RPC_URL=<public read RPC>`
  - `NEXT_PUBLIC_BUNDLER_URL=https://dovizir.com/_bundler/rpc`
  - `NEXT_PUBLIC_INDEXER_URL=/_indexer`

  Do **not** set `NEXT_PUBLIC_DEV_CHAIN`. Publish additively, as `ops/qa/publish-spa.sh` does.
- Root Caddy (needs sudo) for `dovizir.com`: route `/_indexer/*` to the indexer and `/_bundler*` to Alto (with `handle_path`); serve the SPA for everything else. Copy `ops/qa/spa.Caddyfile`, including the `handle` block that keeps `try_files` from swallowing `/_bundler`.

## 4. Monitoring + backups (cron)
```
*/5 * * * * APP_URL=… INDEXER_URL=… BUNDLER_URL=… RPC_URL=… DEPLOYMENT=…/42220.json \
  EXECUTOR=0x… ALERT_WEBHOOK_URL=<slack/telegram relay> node ops/prod/health.mjs
17 3 * * * ops/prod/backup.sh <data>/indexer.db <backup-dir> 30
```
`health.mjs` alerts on any of:
- the app is down;
- the indexer lags by more than 50 blocks;
- the bundler isn't serving the EntryPoint;
- the paymaster deposit drops below 200 CELO (about 4k ops of headroom);
- the executor drops below 20 CELO;
- the protocol is paused.

Copy backups off the box.

## 5. Launch checklist
- [ ] `ops/qa/celo-fork-rehearsal.sh` ends with **E2E OK**.
- [ ] `verify-deployment.mjs` passes on 42220 with the paymaster staked and funded.
- [ ] A test sarraf goes through the product's own sign-up: deposit, then the 7-day average, then certified.
- [ ] A test customer gets through: join link → passkey → desk approval → cash-in at the counter → pay a shop by @handle → cash-out.
- [ ] Recovery is rehearsed on a throwaway account: initiate → 72 h → execute.
- [ ] The responsible-disclosure policy is live (`SECURITY.md`, `/.well-known/security.txt`) and `security@dovizir.com` actually reaches a human. Set it up with Cloudflare Email Routing; test it with a real email. **No paid bounty:** Dovizir has no capital to commit.
- [ ] Free static analysis is clean or triaged: Slither and Aderyn on `packages/contracts/src`.
- [ ] Guarded launch: consider starting below the v1 caps (for example a $200 wallet and a $10k sarraf cap, set through `/admin`) and raising them once the system has run cleanly.
- [ ] Health alerts reach a human.
- [ ] Backups are copied off the box.
- [ ] The real sarraf is onboarded **through the app**, not a script.

## Tron payouts (v1: manual, no bot)
Many customers hold USDT‑TRC20. In v1 the sarraf pays Tron payouts by hand from their own Tron wallet; there is no hot-key bot, a security decision. The sarraf refills that Tron float in bulk from their Celo backing through the Legacy Mesh:
- 0.03% + about $8.50 per send;
- one weekly refill of about $20k costs about 0.07%;
- each payout then costs only Tron energy, about $0.65–4.

Tether freezes Iran-linked Tron addresses, so keep the float small.

## Known v1 limits (accepted)
- Recovery protects a **lost** device, not a stolen unlocked one.
- A sarraf topping up backing before certification pays its own gas (keep about 1 CELO, roughly $0.05, in the desk account).
- An idle account's first bundle of the day may use up to 2× its daily op quota.
- A sybil can claim and release a handle, which retires it permanently.
