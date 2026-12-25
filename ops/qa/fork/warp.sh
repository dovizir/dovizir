#!/usr/bin/env bash
# warp.sh <seconds|7d|72h|twab>: FORK-ONLY test tooling. Moves the anvil fork's
# clock forward, for the 7-day backing average or the 72-hour recovery delay.
# The fork keeps mining every second (--block-time 1) after the jump.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
s="$1"; case "$s" in twab) s=$(( 7 * 86400 + 60 ));; esac
case "$s" in *d) s=$(( ${s%d} * 86400 ));; *h) s=$(( ${s%h} * 3600 ));; esac
cast rpc evm_increaseTime "$s" --rpc-url "$FORK_RPC" >/dev/null
cast rpc evm_mine --rpc-url "$FORK_RPC" >/dev/null
echo "warped +${s}s → $(date -u -d @"$(cast block latest -f timestamp --rpc-url "$FORK_RPC")")"
