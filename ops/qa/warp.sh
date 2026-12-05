#!/usr/bin/env bash
# warp.sh <seconds|7d|72h> — qa TOOLING: move the qa chain's clock forward
# (the 7-day backing average, the 72-hour recovery delay). Dev chains only.
set -euo pipefail
source "$(dirname "$0")/env.sh"
s="$1"; case "$s" in *d) s=$(( ${s%d} * 86400 ));; *h) s=$(( ${s%h} * 3600 ));; esac
[ "$(cast chain-id --rpc-url "$ANVIL_RPC")" = 31337 ] || { echo "not a dev chain"; exit 1; }
cast rpc evm_increaseTime "$s" --rpc-url "$ANVIL_RPC" >/dev/null && cast rpc evm_mine --rpc-url "$ANVIL_RPC" >/dev/null
echo "warped +${s}s → $(date -u -d @"$(cast block latest -f timestamp --rpc-url "$ANVIL_RPC")")"
