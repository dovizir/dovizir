#!/usr/bin/env bash
# warp.sh <seconds|7d|72h|twab> — qa TOOLING: move the qa chain's clock forward
# (the 7-day backing average, the 72-hour recovery delay). Dev chains only.
set -euo pipefail
source "$(dirname "$0")/env.sh"
s="$1"; case "$s" in twab) s=$(( 7 * 86400 ));; esac; case "$s" in *d) s=$(( ${s%d} * 86400 ));; *h) s=$(( ${s%h} * 3600 ));; esac
if [ "$QA_TARGET" != anvil ]; then
  # A public testnet's clock can't be moved. "twab" (the backing average) is
  # short there (TWAB_WINDOW, 15 min): wait it out. Anything else (the 72-hour
  # recovery delay) is refused with exit 3 so callers can skip that step.
  [ "$1" = twab ] || { echo "cannot warp ${s}s on $QA_TARGET (real time)"; exit 3; }
  sleep $(( TWAB_WINDOW + 30 )); echo "waited $(( TWAB_WINDOW + 30 ))s on $QA_TARGET"; exit 0
fi
[ "$(cast chain-id --rpc-url "$ANVIL_RPC")" = 31337 ] || { echo "not a dev chain"; exit 1; }
cast rpc evm_increaseTime "$s" --rpc-url "$ANVIL_RPC" >/dev/null && cast rpc evm_mine --rpc-url "$ANVIL_RPC" >/dev/null
echo "warped +${s}s → $(date -u -d @"$(cast block latest -f timestamp --rpc-url "$ANVIL_RPC")")"
