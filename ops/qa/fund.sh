#!/usr/bin/env bash
# fund.sh <address> [eth=0.01] [usdt=0] — qa TOOLING: give an address test ETH/CELO
# and mock USDT (e.g. a desk account about to sign up as a sarraf through the
# UI). Never touches nonce/code, so a counterfactual smart account can still
# be deployed by its first UserOperation.
set -euo pipefail
source "$(dirname "$0")/env.sh"
ADDR="$1"; ETH="${2:-0.01}"; USDT_AMT="${3:-0}"
if [ "$QA_TARGET" = anvil ]; then
  cur=$(cast balance "$ADDR" --rpc-url "$ANVIL_RPC")
  add=$(cast to-wei "$ETH")
  cast rpc anvil_setBalance "$ADDR" "$(cast to-hex $((cur + add)))" --rpc-url "$ANVIL_RPC" >/dev/null
elif [ "$ETH" != 0 ]; then
  # Public testnet: a real transfer from the qa deployer (faucet-funded). A desk
  # that is not yet a sarraf pays its own gas for its first deposit, as on mainnet.
  cast send "$ADDR" --value "$(cast to-wei "$ETH")" --private-key "$DEPLOYER_KEY" --rpc-url "$ANVIL_RPC" >/dev/null
fi
if [ "$USDT_AMT" != 0 ]; then
  USDT=$(jq -r .usdt "$QA_DEPLOYMENTS/$CHAIN_ID.json")
  cast send "$USDT" "mint(address,uint256)" "$ADDR" "$(( USDT_AMT * 1000000 ))" --private-key "$DEPLOYER_KEY" --rpc-url "$ANVIL_RPC" >/dev/null
fi
echo "$ADDR: $(cast from-wei "$(cast balance "$ADDR" --rpc-url "$ANVIL_RPC")") ETH, $USDT_AMT USDT minted"
