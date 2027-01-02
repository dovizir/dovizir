#!/usr/bin/env bash
# approve-business.sh <sarraf> — qa TOOLING: give a sarraf the business approval
# certification needs, without a check. Test chains only: on an anvil (the qa
# chain or a Celo fork) it impersonates the approver, on Celo Sepolia the
# approver is the qa sarraf's key.
set -euo pipefail
source "$(dirname "$0")/env.sh"
SARRAF="$1"
RPC="${E2E_RPC:-$ANVIL_RPC}"
REG=$(jq -r .sarrafRegistry "${E2E_DEPLOYMENT:-$QA_DEPLOYMENTS/$CHAIN_ID.json}")
approver() { cast call "$REG" "businessApprover()(address)" --rpc-url "$RPC"; }
if [ "$QA_TARGET" = celo-sepolia ] && [ -z "${E2E_RPC:-}" ]; then
  qa_send "$REG" "approveBusiness(address)" "$SARRAF" --private-key "$SARRAF_KEY"
  exit 0
fi
case "$(cast client --rpc-url "$RPC")" in anvil/*) ;; *) echo "not an anvil chain"; exit 1;; esac
as() { # as <from> <cast send args…>
  local from="$1" balance; shift
  balance=$(cast rpc eth_getBalance "$from" latest --rpc-url "$RPC" | tr -d '"')
  cast rpc anvil_impersonateAccount "$from" --rpc-url "$RPC" >/dev/null
  cast rpc anvil_setBalance "$from" 0x8ac7230489e80000 --rpc-url "$RPC" >/dev/null
  cast send "$@" --from "$from" --unlocked --rpc-url "$RPC" >/dev/null
  cast rpc anvil_setBalance "$from" "$balance" --rpc-url "$RPC" >/dev/null
  cast rpc anvil_stopImpersonatingAccount "$from" --rpc-url "$RPC" >/dev/null
}
as "$(approver)" "$REG" "approveBusiness(address)" "$SARRAF"
echo "business approved: $SARRAF"
