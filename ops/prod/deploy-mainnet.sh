#!/usr/bin/env bash
# deploy-mainnet.sh — deploy Dovizir v1 to Base (8453) or Base Sepolia (84532).
#
# Required env:
#   RPC_URL      a reliable RPC for the target chain (paid provider for mainnet)
#   MAINTAINER   the maintainer address (hardware wallet / Safe) — NOT the deployer
#   DEPLOYER     how forge signs: e.g. "--ledger" or "--account deployer" (a cast
#                keystore). Raw private keys are refused for mainnet.
# Optional: USDT (default: Tether on Base), ETHERSCAN_API_KEY (verifies sources).
#
# Flow: preflight checks → simulation against live state → typed confirmation
# → broadcast → verify-deployment.mjs (ALLOW_UNFUNDED=1) → prints the
# maintainer's stake/deposit commands (signed by the maintainer, not here).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
C="$REPO/packages/contracts"
: "${RPC_URL:?set RPC_URL}" "${MAINTAINER:?set MAINTAINER}" "${DEPLOYER:?set DEPLOYER (e.g. --ledger or --account <name>)}"
case "$DEPLOYER" in *--private-key*|0x*) echo "refusing a raw private key for a public chain; use --ledger or a keystore (--account)"; exit 1;; esac

CHAIN=$(cast chain-id --rpc-url "$RPC_URL")
case "$CHAIN" in 8453) NAME="Base MAINNET";; 84532) NAME="Base Sepolia";; *) echo "chain $CHAIN is not Base/Base Sepolia"; exit 1;; esac
USDT="${USDT:-0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2}"
EP=0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789
FACTORY=0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842

echo "== preflight on $NAME ($CHAIN)"
fail() { echo "  ✗ $*"; exit 1; }
[ "$(cast code $EP --rpc-url "$RPC_URL")" != "0x" ] || fail "no EntryPoint v0.6"
[ "$(cast code $FACTORY --rpc-url "$RPC_URL")" != "0x" ] || fail "no Coinbase Smart Wallet factory"
if [ "$CHAIN" = 8453 ]; then
  [ "$(cast code "$USDT" --rpc-url "$RPC_URL")" != "0x" ] || fail "no code at USDT $USDT"
  [ "$(cast call "$USDT" "decimals()(uint8)" --rpc-url "$RPC_URL")" = 6 ] || fail "USDT decimals != 6"
  echo "  ✓ USDT $USDT: $(cast call "$USDT" "symbol()(string)" --rpc-url "$RPC_URL"), 6 decimals"
fi
DEPLOYER_ADDR=$(cd "$C" && cast wallet address $DEPLOYER)
[ "${DEPLOYER_ADDR,,}" != "${MAINTAINER,,}" ] || fail "MAINTAINER must differ from the deployer"
BAL=$(cast balance "$DEPLOYER_ADDR" --rpc-url "$RPC_URL")
echo "  ✓ deployer $DEPLOYER_ADDR balance $(cast from-wei "$BAL") ETH; maintainer $MAINTAINER"
[ "$BAL" -gt 3000000000000000 ] || fail "deployer needs ≥ 0.003 ETH (≈11M gas on Base)"

echo "== simulation against live $NAME state (nothing is sent)"
(cd "$C" && MAINTAINER="$MAINTAINER" USDT="$USDT" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC_URL" $DEPLOYER --sender "$DEPLOYER_ADDR" 2>&1 | tail -25)

read -r -p "Type DEPLOY $CHAIN to broadcast to $NAME: " answer
[ "$answer" = "DEPLOY $CHAIN" ] || { echo "aborted"; exit 1; }

VERIFY=(); [ -n "${ETHERSCAN_API_KEY:-}" ] && VERIFY=(--verify --etherscan-api-key "$ETHERSCAN_API_KEY")
(cd "$C" && MAINTAINER="$MAINTAINER" USDT="$USDT" forge script script/DeployV1.s.sol:DeployV1 \
   --rpc-url "$RPC_URL" $DEPLOYER --sender "$DEPLOYER_ADDR" --broadcast --slow "${VERIFY[@]}")

echo "== verifying wiring"
ALLOW_UNFUNDED=1 RPC_URL="$RPC_URL" node "$REPO/ops/prod/verify-deployment.mjs" "$C/deployments/$CHAIN.json"

PM=$(jq -r .paymaster "$C/deployments/$CHAIN.json")
cat <<NEXT

== maintainer steps (sign with the MAINTAINER wallet, not the deployer):
  cast send $PM "addStake(uint32)" 86400 --value 0.05ether --rpc-url \$RPC_URL <maintainer signer>
  cast send $PM "deposit()" --value 0.2ether --rpc-url \$RPC_URL <maintainer signer>
then re-run:  RPC_URL=\$RPC_URL node ops/prod/verify-deployment.mjs packages/contracts/deployments/$CHAIN.json
and commit packages/contracts/deployments/$CHAIN.{json,env} (public addresses).
NEXT
