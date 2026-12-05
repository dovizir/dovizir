#!/usr/bin/env bash
# fund.sh <address> [eth=0.01] [usdt=0] — qa TOOLING: give an address test ETH
# and mock USDT (e.g. a desk account about to sign up as a sarraf through the
# UI). Never touches nonce/code, so a counterfactual smart account can still
# be deployed by its first UserOperation.
set -euo pipefail
source "$(dirname "$0")/env.sh"
ADDR="$1"; ETH="${2:-0.01}"; USDT_AMT="${3:-0}"
cur=$(cast balance "$ADDR" --rpc-url "$ANVIL_RPC")
add=$(cast to-wei "$ETH")
cast rpc anvil_setBalance "$ADDR" "$(cast to-hex $((cur + add)))" --rpc-url "$ANVIL_RPC" >/dev/null
if [ "$USDT_AMT" != 0 ]; then
  USDT=$(jq -r .usdt "$QA_DEPLOYMENTS/$CHAIN_ID.json")
  cast send "$USDT" "mint(address,uint256)" "$ADDR" "$(( USDT_AMT * 1000000 ))" --private-key "$DEPLOYER_KEY" --rpc-url "$ANVIL_RPC" >/dev/null
fi
echo "$ADDR: $(cast from-wei "$(cast balance "$ADDR" --rpc-url "$ANVIL_RPC")") ETH, $USDT_AMT USDT minted"
