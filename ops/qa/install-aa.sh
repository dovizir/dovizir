#!/usr/bin/env bash
# Install the ERC-4337 stack v1 runs on — EntryPoint v0.6 and Coinbase Smart
# Wallet v1.1 (factory + implementation) — onto the qa anvil, BYTE-FOR-BYTE
# from Celo mainnet (production; byte-identical to Base) and at the SAME addresses, so the app, the paymaster and
# the bundler run against exactly the code they will meet in production.
# Idempotent: skips any address that already has code.
set -euo pipefail
source "$(dirname "$0")/env.sh"
SRC_RPC="${AA_SOURCE_RPC:-https://forno.celo.org}"
RPC="http://127.0.0.1:$ANVIL_PORT"

declare -A AA=(
  [entryPointV06]=0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789
  [senderCreatorV06]=0x7fc98430eAEdbb6070B35B39D798725049088348   # create(EP, nonce 1)
  [cbFactory]=0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842
  [cbImplementation]=0x00000110dCdEdC9581cb5eCB8467282f2926534d
)

for name in entryPointV06 senderCreatorV06 cbFactory cbImplementation; do
  addr=${AA[$name]}
  have=$(cast code "$addr" --rpc-url "$RPC")
  if [ "$have" != "0x" ]; then echo "  = $name $addr (already installed)"; continue; fi
  code=$(cast code "$addr" --rpc-url "$SRC_RPC")
  [ "${#code}" -gt 4 ] || { echo "no code for $name at $addr on $SRC_RPC" >&2; exit 1; }
  cast rpc anvil_setCode "$addr" "$code" --rpc-url "$RPC" >/dev/null
  echo "  + $name $addr ($(( (${#code} - 2) / 2 )) bytes)"
done

# The factory must point at the implementation we installed.
impl=$(cast call "${AA[cbFactory]}" "implementation()(address)" --rpc-url "$RPC")
[ "${impl,,}" = "${AA[cbImplementation],,}" ] || { echo "factory implementation mismatch: $impl" >&2; exit 1; }
echo "AA stack ready on $RPC"
