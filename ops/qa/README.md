# qa.dovizir.com — the demo stack

Runs on rewo as an **unprivileged user** (no sudo needed). The root-owned main
Caddy terminates TLS and routes:

| Public path | Port | Component |
|---|---|---|
| `/_rpc` | 8545 | `rpc-guard.mjs` → anvil on **8645** (private) |
| `/_indexer/*` | 4000 | indexer (Fastify + sqlite) |
| everything else | 3000 | user-level caddy serving `~/dovizir-qa/www` |

The qa chain is a **local anvil with its own chain id, 31337**. It is not a public
chain (production is Celo, 42220), and never shares a public chain's `deployments/` files. The chain is persisted
in `~/dovizir-qa/state/anvil.json` (`--state`, dumped every 30 s and on stop).

## qa on Celo Sepolia (public testnet)

qa can also run on **Celo Sepolia** (chain 11142220), Celo's public testnet. That gives real 1-second
blocks, Celo's fee market and a public explorer, so it doubles as the dress rehearsal for the
Celo mainnet deploy. Which chain qa uses is stored in `~/dovizir-qa/target` (`anvil` or `celo-sepolia`).

```bash
ops/qa/celo-sepolia.sh keys      # testnet-only keys → ~/dovizir-qa/celo-sepolia/keys.env (600)
ops/qa/celo-sepolia.sh status    # addresses and balances: fund the DEPLOYER (~14 CELO)
ops/qa/celo-sepolia.sh faucet    # 3 CELO via the faucet API (needs ~/dovizir-qa/faucet.env)
ops/qa/celo-sepolia.sh deploy    # factory replay, Alto sims, DeployV1, paymaster, qa sarraf
ops/qa/celo-sepolia.sh certify   # 15 minutes after deploy: the qa sarraf is certified
ops/qa/celo-sepolia.sh switch    # point bundler, guard and indexer at it; republish the SPA
```

Differences from the local chain:
- **Coinbase Smart Wallet:** the factory isn't on Celo Sepolia, so `deploy` replays its original
  Celo mainnet deployment transactions through the Safe singleton factory. That gives the same
  addresses, and the script checks the bytecode is identical.
- **USDT:** a 6-decimal, open-mint test token, because Tether has none on the testnet.
- **Time:** the clock can't be moved. The backing average uses a **15-minute** window (`TWAB_WINDOW`;
  mainnet uses 7 days), and `warp.sh twab` waits it out. The 72-hour recovery delay is real, so
  the browser e2e stops after the recovery request is started and withdrawn.
- **Dev demos:** off (`NEXT_PUBLIC_DEV_CHAIN=0`): the app behaves like production.

## Commands

```bash
ops/qa/deploy-local.sh --fresh   # wipe, deploy all contracts, seed the demo world
ops/qa/deploy-local.sh           # re-seed only (idempotent)
ops/qa/publish-spa.sh            # build the SPA for qa and publish additively
ops/qa/stack.sh status           # anvil guard indexer web
ops/qa/stack.sh restart indexer
```

A crontab `@reboot` entry runs `stack.sh start`. The September stack ran under
nohup and died with the next reboot.

## Account recovery e2e (`e2e-recovery.mjs`)
Runs every recovery path in a browser with virtual passkeys against a **fresh local anvil stack** (31337): use your own `QA_HOME` and ports, never the live qa ones (`env.sh` honours `QA_HOME`, `ANVIL_PORT`, `GUARD_PORT`, `INDEXER_PORT`, `BUNDLER_PORT`, `PUBLIC_ORIGIN`). qa uses the dev code sender (`RECOVERY_CODE_SENDER=dev`, codes in `$RECOVERY_DEV_OUTBOX`) and anvil #3 as the recovery signer. The chain's state accumulates (the certification floor rises), so deploy `--fresh` before each run.

The qa sarraf is a plain key, so `deploy-v1.sh` exempts it from the no-words limit (`DEV_WORDS_EXEMPT`, refused on real chains).

## Toman flow 1 e2e (`e2e-toman-flow1.mjs`)
The QR sale at another sarraf's representative, in two browser contexts (a customer of sarraf A, a shop of sarraf B), on a **fresh local anvil stack** of your own like the recovery e2e. Before `deploy-v1.sh --fresh`, add `TOMAN_KEEPER_KEY` (a public anvil dev key such as #6, never a real one) to `$QA_HOME/secrets.env` so the keeper runs too. Serve the SPA with `/_rpc`, `/_indexer` and `/_bundler` from one origin with `e2e-origin.Caddyfile` (fill its placeholders with `sed`), then `OUT=<dir> node ops/qa/e2e-toman-flow1.mjs $PUBLIC_ORIGIN`. It shoots every flow-1 screen at 360px in en and fa into `$OUT`. A short `TWAB_WINDOW` (e.g. 120) keeps the certification warp quick.


## Toman flow 2 e2e (`e2e-toman-flow2.mjs`)
A customer buying hawala with toman at a representative (cash, کارتخوان, transfer, and a transfer from another name sent back) and the representative settling with its sarraf (toman with a receipt, then hawala at the mid rate), on the same kind of fresh local stack as flow 1 (`TOMAN_KEEPER_KEY` in `$QA_HOME/secrets.env`, `TWAB_WINDOW=120`, `e2e-origin.Caddyfile`). `OUT=<dir> node ops/qa/e2e-toman-flow2.mjs $PUBLIC_ORIGIN` shoots every flow-2 screen at 360px in en and fa into `$OUT`.
## Why the RPC guard exists

## Toman large orders e2e (`e2e-toman-large.mjs`)
Flows 3 and 4 (large orders split over several representatives) on the same kind of fresh local stack as flow 2 (`TOMAN_KEEPER_KEY` in `$QA_HOME/secrets.env`, `TWAB_WINDOW=120`, `e2e-origin.Caddyfile`). A 10,000 USDT sale: the shortfall before any toman is held, the split within every bank limit, one part declined and given to another shop, one part the shop cannot pay (the hawala is divided by what arrived), one part that three days of silence count as received while another is still open, which the customer stops with "Not received"; then a 2,000 USDT purchase paid into two shops' stored accounts, where the sarraf sees on its desk until when its shops can answer and says "Not received" for one of them; and the rates page's cost warning. `OUT=<dir> node ops/qa/e2e-toman-large.mjs $PUBLIC_ORIGIN` shoots every new screen at 360px in en and fa into `$OUT`.

## Toman disputes e2e (`e2e-toman-dispute.mjs`)
A dispute run to each of its endings, on the same kind of fresh local stack as flow 1 (`TOMAN_KEEPER_KEY` in `$QA_HOME/secrets.env`, `TWAB_WINDOW=120`, `e2e-origin.Caddyfile`). Five certified desks (the customer's sarraf, the deal's sarraf and three judges who agree to judge on `/desk/judge`) and four flow-1 sales marked sent: the shop gives way (the customer's account is at its limit, so the hawala waits and is taken from the home screen later); the first judge decides (after the customer refuses one drawn judge); the customer's "Not received" is signed and sent by the keeper while the bundler is cut off, and the second judge decides; neither judge decides, the part is Undecided and both sides sign a split. A fifth sale is never answered: an app just opened says that a payment waits and until when, and after 3 days the shop releases it itself while the keeper has no gas; a sixth is released by the keeper. After each ending the customer downloads the Persian evidence PDF and the script checks its `records.json` and embedded images against the escrow (with `evidence-pdf-files.mts`). `OUT=<dir> node ops/qa/e2e-toman-dispute.mjs $PUBLIC_ORIGIN` shoots every dispute screen at 360px in en and fa into `$OUT`, with the PDFs.

## Sealed payments e2e (`e2e-sealed-pay.mjs`)
A payment to a @handle with real accounts, bundler, paymaster and indexer on a **fresh local anvil stack** of your own: delivered in about a second, returned when the recipient cannot hold more, and taken back by the payer when nobody opens it. It checks that no server answer contains the recipient's address and prints the gas. No browser needed; usage is in the script's header. It moves the chain's clock.

Anvil exposes cheat methods (`anvil_reset`, `evm_increaseTime`, `anvil_setBalance`),
and its accounts are **unlocked**: #0 is the maintainer, #1 the demo sarraf.
Without the guard, anyone on the internet could wipe the demo mid-pitch, or act
as the maintainer through `eth_sendTransaction`. The guard passes only what a
real chain accepts from a stranger: reads and already-signed raw transactions
(`rpc-guard.test.mjs`). Operators and scripts use `127.0.0.1:8645` directly.

## State and secrets (`~/dovizir-qa`, never committed)

- `deployments/31337.{json,env}`: addresses, read by the indexer and the SPA build
- `secrets.env`: directory pepper and admin token, generated once; the
  indexer appends the web-push VAPID key pair (`VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY`) on its first start with push (`PUSH_SECRETS_FILE`, set
  by `stack.sh`). Keep a copy with the rest of `~/dovizir-qa`; losing it only
  means testers turn "Notify me" on again. Push is best effort: the qa phones
  need a reachable push service (FCM for Android Chrome), and the app works
  the same without it
- `sarraf-profiles.json`: sponsor branding, served only while the sarraf is certified
- `logs/`: one log per component, plus `deploy.log`, `spa-build.log` and `boot.log`

## Demo world (seed.mjs)

- **صرافی گلستان** (anvil #1): certified after a time-warped 7-day backing average.
- **Offline-notes personas**: members, with insurance reserves funded.
- **Invite link**: `https://qa.dovizir.com/?sarraf=0x70997970C51812dc3A010C7d01b50e0d17dc79C8`
