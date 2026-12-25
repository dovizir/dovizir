# shellcheck shell=bash
# Shared guard for the FORK-ONLY test tooling in ops/qa/fork/ (used by
# ops/prod/dress-rehearsal.sh, and by e2e-browser.mjs with E2E_TARGET=celo-fork).
# These scripts use anvil cheat codes (impersonation, time travel), so they
# refuse anything that is not a local anvil node. No production script
# (ops/prod/*) calls them; only the rehearsal does.
export PATH="$HOME/.foundry/bin:$PATH"
: "${FORK_RPC:?set FORK_RPC to the local anvil fork, e.g. http://127.0.0.1:8756}"
case "$FORK_RPC" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "FORK_RPC must be a local anvil, got $FORK_RPC" >&2; exit 1;; esac
cast rpc anvil_nodeInfo --rpc-url "$FORK_RPC" >/dev/null 2>&1 || { echo "$FORK_RPC is not an anvil node" >&2; exit 1; }
