# The demo: every finished feature on

A QA-style deployment with courier notes, shop cash-in, the offline serial feed
and web push switched on. The profile is `ops/demo/env.sh` and only
`ops/demo/demo.sh` reads it: `ops/qa`, `ops/prod` and a plain app build keep
every flag off. This is for demonstration with test money. Do not run it from
the `main` branch or against production.

## What you need

`forge`, `cast`, `anvil`, `caddy`, `jq`, `openssl`, `node` 20+, `npm`, `pnpm`,
`curl`, and network access to `forno.celo.org` (the local chain copies the real
ERC-4337 bytecode from Celo) and npm (Alto, the bundler). `ALTO_SRC=<dir>`
copies an existing Alto install instead of downloading it.

Phones need an **HTTPS origin** (passkeys, camera, push). Everything, `/_rpc`,
`/_indexer` and `/_bundler` included, is served on one port, so any HTTPS proxy
or tunnel in front of `127.0.0.1:36000` works. Choose the hostname before the
phones create accounts: passkeys belong to the hostname.

## Start it

Local chain (anvil), own directory `~/dovizir-demo`, ports 36000-36004:

```bash
DEMO_ORIGIN=https://demo.example.com ops/demo/demo.sh up anvil --fresh
```

On the qa hostname instead (the root Caddy already routes it). Stop qa first;
its state in `~/dovizir-qa` is not touched:

```bash
ops/qa/stack.sh stop
DEMO_ORIGIN=https://qa.dovizir.com WEB_PORT=3000 INDEXER_PORT=4000 GUARD_PORT=8545 \
  ANVIL_PORT=8645 BUNDLER_PORT=4337 ops/demo/demo.sh up anvil --fresh
# afterwards: the same variables with `demo.sh stop`, then ops/qa/stack.sh start
```

Celo Sepolia (public testnet, real 1 s blocks and fees). The first run creates
testnet keys in `~/dovizir-demo/celo-sepolia/keys.env` and stops; fund the
DEPLOYER with about 14 test CELO from https://faucet.celo.org/celo-sepolia and
run it again (the backing average takes 15 minutes):

```bash
DEMO_ORIGIN=https://demo.example.com ops/demo/demo.sh up celo-sepolia
```

Pass the same environment variables to every later command:

```bash
ops/demo/demo.sh status
ops/demo/demo.sh stop
ops/demo/demo.sh fund <address> 0 60000     # test USDT (no coin needed)
ops/demo/demo.sh warp 72h                   # anvil only, see step 8
ops/demo/demo.sh publish                    # rebuild the app
```

A deployment made before sarraf-paid network fees (tanks) must be redone with
`--fresh`: the paymaster changed.

## Network fees: each sarraf's tank

A member's operation, courier relays included, is paid from its **sarraf's tank**
in the paymaster; a desk pays for itself from its own. The maintainer's balance
never pays for payments.

- **The seeded desk** starts with 5 ETH in its tank (`deploy-v1.sh`), so seeded
  members, shops and anyone who joins it by the invite link can pay at once.
- **A new tester desk** needs test USDT and no coin:
  `ops/demo/demo.sh fund <desk address> 0 60000`, then on `/desk`, **Network fee
  balance**, **Add from my USDT** (5 is plenty; the phone asks twice). Do this
  first: until then the desk can do nothing, the 12 words included. **Take back
  as USDT** returns it.
- The exchange is `MockTankSwap` at a fixed rate (the local chain has no
  Uniswap); the deploy puts 1,000 ETH in it with `stock()`. On Celo Sepolia
  nothing stocks it, so to use the panel there send it test CELO first:
  `cast send <tankSwap> "stock()" --value 5ether`.
- **Add from Tron is off** on every test chain: it would move real USDT on the
  real Tron network to a real Celo address that this demo can never see. The
  panel shows that note instead of the wallet, address and bridge link. It
  exists only in a Celo mainnet build.

`up` deploys, starts the stack, builds the app with the flags on, and seeds: a
certified sarraf (صرافی گلستان), a member holding 5,000 USDT, two shops with
cash-in on, their @handles (claimed off chain with a wallet signature), and an IRR
rate (shown as toman). It prints the seeded sarraf's invite link. The seeded accounts are server-side test keys
(`demo-keys.env`); they show a living network but no phone can sign in as them.
Phones make their own accounts, as below.

## What members see

No screen for a member or a shop shows an address or a transaction. People are
@handle, sarraf name, and a six-digit **check code** that both phones work out
from the account itself: the payer's confirmation and the payee's Receive screen
must show the same number. The desk sees addresses. The one exception is
Recovery, "Advanced: my account address" (closed by default), used to link
another phone.

## Demo script

Four phones (or browser profiles): **Desk**, **Sara** (customer), **Shop**,
**Spare** (Sara's second phone). Use Chrome on Android or Safari on iOS.

### Recovery words: under 1,000 without them
An account that has not registered its twelve recovery words holds **less than
1,000 USDT of hawala** (IouToken enforces it; no key waives it). Every payer is
told before sending, without learning the recipient's balance. A tester turns
them on once: the app asks by itself after wallet creation (desk) or after the
sarraf's approval (customer, shop); "Later" leaves a red banner that leads to
**Recovery** (`/recovery`, desk `/desk/account-recovery`) and **Write down my 12
words**. Write them, type three back, confirm with the passkey. It is paid from
the sarraf's tank; a new desk fills its own first (above). Then that account can
receive 1,000 or more.

A recovery by the sarraf or by Dovizir removes the words: write new ones.

The seeded member (5,000) and the qa sarraf are plain test keys that can never
register words, so this test deployment exempts exactly those two at deploy
(`DEV_WORDS_EXEMPT`, refused on a production chain). Courier mode needs no
exemption: the relay moves hawala and never holds it. If `Escrow` is ever added,
it has to be in the exempt list at deploy, which cannot be changed afterwards.

### 1. A sarraf opens a desk
1. Desk: open `<origin>/welcome`, create the wallet, "Continue without an invite". Copy the address.
2. You: `ops/demo/demo.sh fund <desk address> 0 60000`, then Desk opens `/desk`, adds 5 USDT to its **Network fee balance**, and writes down its 12 words.
3. Desk: `/desk`, deposit 20000 USDT: the desk gets 20000 hawala of its own. Wait 2 minutes (15 on Celo Sepolia), then **Evaluate**. The desk is certified.
4. Desk: `/desk/rates`, buy 1000000, sell 1020000, min 1, max 100000, **Sign & publish**.
5. Desk: `/desk/members`, copy the invite link (or show it as a QR).

### 2. Customers join, with push
1. Sara, Shop: open the invite link, create a wallet, "Join with this sarraf", send the request.
2. Desk: `/desk/members`, show requests, ask for the phone's check code and compare, "ID checked", **Approve**. Turn **Notify me** on (Security) on each phone first to see the pushes arrive.
3. Sara: write down the 12 words (needed here: she is about to receive 5,000), answer the sarraf recovery question (turn it on), claim an @handle. Shop likewise.
4. Desk: set Shop's KYC level to **2 (shop)** and Sara's to 1.

### 3. A balance well above $2,000
Desk: `/desk/counter`, send 5000 to Sara's @handle and 500 to Shop (out of the
desk's own hawala; a desk can give it only while certified, and only to its members).
Sara's home shows the whole balance; there is no wallet cap. Sara pays Shop
20 USDT: note the confirmation screen with the check code (Shop's Receive screen shows the same) and the first-payment warning.

**The issuance fee panel.** The desk dashboard and Counter show the fee card:
free until the whole network has issued $10M, then at most 0.1% of each deposit,
taken out of it (desks first certified in the first 182 days that deposited over
$100k beforehand are exempt for 182 days). Sending hawala to customers is free.
To show it switching on (anvil only): run `ops/demo/demo.sh near-fee`, then Desk
deposits 100 USDT on `/desk` (free: it is the crossing deposit) and 100 again
(99.9 hawala is minted). `/desk/ledger` and the maintainer's `/admin` show it too.
A deposit also restarts the desk's own 24 h wait before it can redeem.

### 4. Shop cash-in
1. Desk: `/desk/shop-cash-in`, enter Shop's @handle, daily limit 500, commission 0.5, **Switch on**.
2. Shop: home, **Cash at a shop**, enter 40, scan Sara's receive code (or type her @handle), create the order.
3. Sara: open the order (push, or **Cash at a shop**), check the matching code, **I agree to these amounts**.
4. Shop: **I received the cash**, then **Send the hawala**. Both see it complete.
5. Try 150 (over the per-sale limit) to see the refusal. Open another order and use "Ask the sarraf to check"; release it from the desk.

### 5. Courier: paying with no internet
1. Sara and Shop: home, **Offline pay**, **Turn on** (once, online). Open the pay screen once while online.
2. Shop: open **Receive a note**: it shows Shop's offline code and check code. Put **Sara** in airplane mode. Sara: Offline pay, **Pay offline**, scan that code (a @handle only works online), 30, **Sign note**, compare the check code on the confirmation with Shop's screen, confirm with the passkey. A QR appears.
3. Put **Shop** in airplane mode. Shop: Offline pay, **Receive a note**, scan Sara's QR. It shows the checks and the offline allowance.
4. Take Shop online. The note settles; "Settled: the money is yours". Sara's home showed the amount as held until then.
5. Refusal: sign a note for 120 to a level-0 payee, or over the allowance, and the receiving phone says not to accept it.

### 6. Add and remove a device
1. Spare: open `<origin>/recovery`, **create a key on this phone**; a QR and a 4-digit code appear.
2. Sara: `/recovery`, the spare device card, **Add a device**, scan the QR, read the warning, type the code, confirm. Sara gets a "new device" push.
3. Spare: scan the code under Sara's Recovery page, **Advanced: my account address**, and link the account. It shows Sara's balance.
4. Sara: `/recovery`, **Who can spend your money**, remove the spare. The spare can no longer pay.

### 7. Cash in, cash out, private history
Sara: `/cash-in` (request a quote; Desk quotes at `/desk/rfq`, shares bank
details, confirms the receipt) and `/cash-out`. Desk: `/desk/ledger`.

### 8. Recovery (do this last)
1. Spare: clear the site data, open `<origin>/recovery`, create a key.
2. Desk: `/desk/recovery`, enter Sara's @handle and the spare's key, **Start recovery**. Sara gets an alert and could veto.
3. On anvil only: `ops/demo/demo.sh warp 72h`. (On Celo Sepolia the 72 hours are real.)
4. Desk: **Complete recovery**. Spare: scan the account code on that desk page and link the account.

The warp moves the chain ahead of the phones' clocks, so unsettled offline
notes and open cash-in orders expire. Run `up --fresh` before the next show
(phones then create new accounts).

## Not switched on, and why

| Feature | Switch | Why it stays off |
|---|---|---|
| P2P market and escrow | `INDEXER_ENABLE_P2P=1` | Screens are unrouted, `Escrow` is not deployed by `DeployV1`, and the REST routes trust an unsigned `?as=`. |
| Carved offline notes (NoteVault) | none | Screens are unrouted and `NoteVault` is not deployed. `INDEXER_ENABLE_NOTES` only serves the serial feed. |
| Purchase insurance / POS `payShop` | none | Contract not deployed; screens fall back to a plain payment. |
| WalletConnect | `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | Needs a project id from WalletConnect. |

The serial feed's `POST /serials` accepts unauthenticated data: turn it off
(`INDEXER_ENABLE_NOTES=0`) if the demo stays public for long.

## Checking it

`ops/demo/e2e-demo.mjs` plays the script above on the local stack with virtual
passkeys, including a new desk filling and taking back its tank (about 6 minutes; needs `playwright-core`, `PW_PKG=<package.json>` to
point at it). Start the stack without `DEMO_ORIGIN`, then:

```bash
ops/demo/demo.sh up anvil --fresh
node ops/demo/e2e-demo.mjs http://localhost:36000
```

It warps the chain for the recovery step, so run `up --fresh` again afterwards.

Account recovery itself (words, spare device, sarraf, phone + email, hardware
wallet) is checked by `ops/qa/e2e-recovery.mjs`, on a fresh demo stack too:
run it with `QA_HOME=$DEMO_HOME`, the demo's ports and
`PUBLIC_ORIGIN=http://localhost:36000`. It warps the chain, so `up --fresh`
afterwards. Phone + email on the demo uses the dev code sender: codes are
written to `$DEMO_HOME/recovery-outbox.jsonl` and never reach a phone.
