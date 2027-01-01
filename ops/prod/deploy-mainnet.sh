#!/usr/bin/env bash
# deploy-mainnet.sh — deploy Dovizir v1 to Celo (42220, production) or Celo Sepolia
# (11142220, rehearsal). Base (8453/84532) is still accepted.
#
# Required env:
#   RPC_URL      a reliable RPC for the target chain (paid provider for mainnet)
#   MAINTAINER   the maintainer address (hardware wallet / Safe) — NOT the deployer
#   BUSINESS_APPROVER  the wallet that approves checked businesses, which certification
#                needs: its own wallet too. Set in the deployment itself; the maintainer
#                can name another later with SarrafRegistry.setBusinessApprover.
#   DEPLOYER     how forge signs: e.g. "--ledger" or "--account deployer" (a cast
#                keystore). Raw private keys are refused for mainnet.
# Optional: RECOVERY_SIGNER (the dedicated wallet that signs Dovizir's phone + email
#           recoveries; NOT the maintainer or deployer. Unset = that recovery is off
#           until the maintainer calls RecoveryModule.setDovizirRecoverer),
#           SEAL_OPENER (the server's account that opens sealed payments, printed by
#           ops/prod/seal-opener.mjs; unset = none until SealedPay.setOpener),
#           USDT (default: Tether's USDT on Celo / Base; REQUIRED on testnets — a 6-dp
#           test token), ETHERSCAN_API_KEY (Celoscan/Basescan; verifies sources).
#
# Run as is, it is interactive (typed confirmation on stdin). The only test use is
# ops/prod/dress-rehearsal.sh, which drives THIS script against an anvil fork with
# a throwaway keystore and pipes the confirmation in.
#
# Flow: preflight checks → simulation against live state → typed confirmation
# → broadcast → verify-deployment.mjs (ALLOW_UNFUNDED=1) → prints the
# maintainer's stake/deposit commands (signed by the maintainer, not here).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
C="$REPO/packages/contracts"
: "${RPC_URL:?set RPC_URL}" "${MAINTAINER:?set MAINTAINER}" "${DEPLOYER:?set DEPLOYER (e.g. --ledger or --account <name>)}"
: "${BUSINESS_APPROVER:?set BUSINESS_APPROVER (the wallet that approves checked businesses)}"
case "$DEPLOYER" in *--private-key*|0x*) echo "refusing a raw private key for a public chain; use --ledger or a keystore (--account)"; exit 1;; esac
# DeployV1 reads these from the environment and would silently deploy with them
# (a shell that once sourced ops/qa/env.sh for Celo Sepolia exports TWAB_WINDOW=900,
# which would make the 7-day backing average 15 minutes on mainnet, IMMUTABLY).
[ -z "${PRIVATE_KEY:-}" ] || { echo "refusing: PRIVATE_KEY is set in the environment (DeployV1 would sign with it); unset it"; exit 1; }
OVERRIDES=(TWAB_WINDOW ENTRYPOINT CB_FACTORY WALLET_CAP SARRAF_CAP OPS_PER_DAY MAX_COST_PER_OP SARRAF_OPS_PER_DAY MAX_FEE_PER_GAS MAX_PRIORITY_FEE_PER_GAS DEV_WORDS_EXEMPT)

CHAIN=$(cast chain-id --rpc-url "$RPC_URL")
case "$CHAIN" in
  42220)    NAME="Celo MAINNET"; SYM=CELO; MAINNET=1; USDT="${USDT:-0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e}"
            MIN_BAL=10000000000000000000; STAKE=100; DEPOSIT=100;;   # 37M gas at 200 gwei ≈ 7.5 CELO; hold ~15
  11142220) NAME="Celo Sepolia"; SYM=CELO; MAINNET=0; MIN_BAL=5000000000000000000; STAKE=10; DEPOSIT=20;;
  8453)     NAME="Base MAINNET"; SYM=ETH; MAINNET=1; USDT="${USDT:-0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2}"
            MIN_BAL=3000000000000000; STAKE=0.05; DEPOSIT=0.2;;
  84532)    NAME="Base Sepolia"; SYM=ETH; MAINNET=0; MIN_BAL=3000000000000000; STAKE=0.01; DEPOSIT=0.05;;
  *) echo "chain $CHAIN is not Celo / Celo Sepolia / Base / Base Sepolia"; exit 1;;
esac
if [ "$MAINNET" = 1 ]; then
  for v in "${OVERRIDES[@]}"; do
    [ -z "${!v:-}" ] || { echo "refusing: $v is set in the environment; a mainnet deploy uses DeployV1's production parameters only (unset it)"; exit 1; }
  done
fi
: "${USDT:?set USDT to a 6-decimal test token on $NAME}"
EP=0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789
FACTORY=0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842

echo "== preflight on $NAME ($CHAIN)"
fail() { echo "  ✗ $*"; exit 1; }
[ "$(cast code $EP --rpc-url "$RPC_URL")" != "0x" ] || fail "no EntryPoint v0.6"
[ "$(cast code $FACTORY --rpc-url "$RPC_URL")" != "0x" ] || fail "no Coinbase Smart Wallet factory"
[ "$(cast code "$USDT" --rpc-url "$RPC_URL")" != "0x" ] || fail "no code at USDT $USDT"
[ "$(cast call "$USDT" "decimals()(uint8)" --rpc-url "$RPC_URL")" = 6 ] || fail "USDT decimals != 6"
echo "  ✓ USDT $USDT: $(cast call "$USDT" "symbol()(string)" --rpc-url "$RPC_URL"), 6 decimals"
DEPLOYER_ADDR=$(cd "$C" && cast wallet address $DEPLOYER)
[ "${DEPLOYER_ADDR,,}" != "${MAINTAINER,,}" ] || fail "MAINTAINER must differ from the deployer"
if [ -n "${SEAL_OPENER:-}" ]; then
  export SEAL_OPENER
  echo "  ✓ sealed payments are opened by $SEAL_OPENER"
else
  echo "  ! SEAL_OPENER unset (ops/prod/seal-opener.mjs prints it): members cannot pay each other until the maintainer calls SealedPay.setOpener"
fi
if [ -n "${RECOVERY_SIGNER:-}" ]; then
  [ "${RECOVERY_SIGNER,,}" != "${MAINTAINER,,}" ] && [ "${RECOVERY_SIGNER,,}" != "${DEPLOYER_ADDR,,}" ] \
    || fail "RECOVERY_SIGNER must be its own wallet (not the maintainer or deployer)"
  export RECOVERY_SIGNER
  echo "  ✓ recovery signer $RECOVERY_SIGNER"
else
  echo "  ! RECOVERY_SIGNER unset: phone + email recovery is off until the maintainer sets a key"
fi
for other in "$MAINTAINER" "$DEPLOYER_ADDR" "${RECOVERY_SIGNER:-}"; do
  [ "${BUSINESS_APPROVER,,}" != "${other,,}" ] || fail "BUSINESS_APPROVER must be its own wallet (not the maintainer, deployer or recovery signer)"
done
export BUSINESS_APPROVER
echo "  ✓ business approver $BUSINESS_APPROVER"
BAL=$(cast balance "$DEPLOYER_ADDR" --rpc-url "$RPC_URL")
echo "  ✓ deployer $DEPLOYER_ADDR balance $(cast from-wei "$BAL") $SYM; maintainer $MAINTAINER"
# Wei amounts overflow bash integers above ~9.2 CELO: compare them as decimal strings.
gt() { [ ${#1} -gt ${#2} ] || { [ ${#1} -eq ${#2} ] && [[ "$1" > "$2" ]]; }; }
gt "$BAL" "$MIN_BAL" || fail "deployer needs ≥ $(cast from-wei $MIN_BAL) $SYM (≈37M gas)"

echo "== simulation against live $NAME state (nothing is sent)"
(cd "$C" && MAINTAINER="$MAINTAINER" USDT="$USDT" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC_URL" $DEPLOYER --sender "$DEPLOYER_ADDR" 2>&1 | tail -25)

read -r -p "Type DEPLOY $CHAIN to broadcast to $NAME: " answer
[ "$answer" = "DEPLOY $CHAIN" ] || { echo "aborted"; exit 1; }

# --verify only: forge reads the key from ETHERSCAN_API_KEY itself. Passing it as
# --etherscan-api-key would put it in argv, readable by every user through ps.
VERIFY=(); [ -n "${ETHERSCAN_API_KEY:-}" ] && VERIFY=(--verify)
(cd "$C" && MAINTAINER="$MAINTAINER" USDT="$USDT" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC_URL" $DEPLOYER --sender "$DEPLOYER_ADDR" --broadcast --slow "${VERIFY[@]}")

# The indexer starts from the deploy block, not genesis (stack.sh reads <chain>.startblock).
B=$(jq -r '.receipts[0].blockNumber' "$C/broadcast/DeployV1.s.sol/$CHAIN/run-latest.json")
printf '%d\n' "$B" > "$C/deployments/$CHAIN.startblock"
echo "  deploy block $(cat "$C/deployments/$CHAIN.startblock") → deployments/$CHAIN.startblock"

echo "== verifying wiring"
ALLOW_UNFUNDED=1 RPC_URL="$RPC_URL" node "$REPO/ops/prod/verify-deployment.mjs" "$C/deployments/$CHAIN.json"

PM=$(jq -r .paymaster "$C/deployments/$CHAIN.json")
cat <<NEXT

== maintainer steps (sign with the MAINTAINER wallet, not the deployer):
  cast send $PM "addStake(uint32)" 86400 --value ${STAKE}ether --rpc-url \$RPC_URL <maintainer signer>
  cast send $PM "deposit()" --value ${DEPOSIT}ether --rpc-url \$RPC_URL <maintainer signer>
  (amounts in $SYM. deposit() is the maintainer's own balance: recovery vetoes, account-security calls
   a sarraf's empty tank cannot pay, and the float for USDT top-ups. Each sarraf pays its members' gas.)
then re-run:  RPC_URL=\$RPC_URL node ops/prod/verify-deployment.mjs packages/contracts/deployments/$CHAIN.json
and commit packages/contracts/deployments/$CHAIN.{json,env,startblock} (public addresses).
NEXT
