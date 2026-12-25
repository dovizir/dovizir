#!/usr/bin/env bash
# fund.sh <address> [native=1] [usdt=0]: FORK-ONLY test tooling. Gives an
# address native CELO (anvil_setBalance) and REAL Celo Tether USDT, taken from
# the USDT0 Legacy Mesh pool by impersonation. It never touches nonce or code,
# so a counterfactual smart account can still be deployed by its first UserOperation.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
ADDR="$1"; NATIVE="${2:-1}"; USDT_AMT="${3:-0}"
USDT="${USDT:-0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e}"
WHALE="${USDT_WHALE:-0xf10e161027410128e63e75d0200fb6d34b2db243}"   # Legacy Mesh: real Celo USDT liquidity
cur=$(cast balance "$ADDR" --rpc-url "$FORK_RPC")
new=$(python3 -c "import sys; print(hex(int(sys.argv[1]) + int(sys.argv[2])))" "$cur" "$(cast to-wei "$NATIVE")")
cast rpc anvil_setBalance "$ADDR" "$new" --rpc-url "$FORK_RPC" >/dev/null
if [ "$USDT_AMT" != 0 ]; then
  cast rpc anvil_impersonateAccount "$WHALE" --rpc-url "$FORK_RPC" >/dev/null
  cast rpc anvil_setBalance "$WHALE" 0x56BC75E2D63100000 --rpc-url "$FORK_RPC" >/dev/null
  cast send "$USDT" "transfer(address,uint256)" "$ADDR" "$(( USDT_AMT * 1000000 ))" \
    --from "$WHALE" --unlocked --rpc-url "$FORK_RPC" >/dev/null
  cast rpc anvil_stopImpersonatingAccount "$WHALE" --rpc-url "$FORK_RPC" >/dev/null
fi
usdt=$(cast call "$USDT" "balanceOf(address)(uint256)" "$ADDR" --rpc-url "$FORK_RPC" | awk '{print $1}')
echo "$ADDR: $(cast from-wei "$(cast balance "$ADDR" --rpc-url "$FORK_RPC")") CELO, $((usdt / 1000000)) USDT (real Tether, fork)"
