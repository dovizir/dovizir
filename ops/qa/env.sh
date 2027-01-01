# shellcheck shell=bash
# Shared settings for the qa stack. Sourced by stack.sh / deploy-local.sh.
#
# Topology (qa.dovizir.com, main Caddy is root-owned and routes):
#   /_indexer/* → :4000 indexer      /_rpc → :8545 rpc-guard → :8645 anvil
#   everything else → :3000 our user-level caddy: static SPA, and
#   /_bundler → :4337 Alto (ERC-4337 bundler, EntryPoint v0.6)
# Everything runs as the unprivileged user; state lives in $QA_HOME.

export REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
export QA_HOME="${QA_HOME:-$HOME/dovizir-qa}"
export QA_STATE="$QA_HOME/state" QA_LOGS="$QA_HOME/logs" QA_WWW="$QA_HOME/www"
export QA_DEPLOYMENTS="$QA_HOME/deployments"
export PATH="$HOME/.foundry/bin:$PATH"

# Which chain qa runs on: "anvil" (local dev chain, default) or "celo-sepolia"
# (Celo's public testnet). Persisted in $QA_HOME/target so @reboot keeps it.
export QA_TARGET="${QA_TARGET:-$(cat "$QA_HOME/target" 2>/dev/null || echo anvil)}"
export CHAIN_ID=31337                       # the qa chain's OWN id — never a public chain's (Celo is 42220)
export ANVIL_PORT="${ANVIL_PORT:-8645}"     # private: operators + bundler only
export GUARD_PORT="${GUARD_PORT:-8545}"     # public via Caddy /_rpc
export INDEXER_PORT="${INDEXER_PORT:-4000}"
export WEB_PORT="${WEB_PORT:-3000}"
export BUNDLER_PORT="${BUNDLER_PORT:-4337}" # public via the SPA caddy /_bundler
export ANVIL_RPC="http://127.0.0.1:$ANVIL_PORT"
export PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-https://qa.dovizir.com}"

# Anvil's deterministic dev keys (PUBLIC — never use outside a dev chain).
export DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80   # #0
export SARRAF_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d     # #1 qa sarraf
export MAINTAINER_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a # #2
export BUNDLER_EXECUTOR_KEY=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97 # #8
export BUNDLER_UTILITY_KEY=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6  # #9
export ENTRYPOINT_V06=0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789
export QA_SARRAF_ADDRESS=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 # address of SARRAF_KEY
# Dovizir phone + email recovery: its own signer (anvil #3, PUBLIC) and the dev
# code sender, which writes every code to a file. Never possible on Celo mainnet.
export RECOVERY_KEY=0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6 # #3
export RECOVERY_CODE_SENDER="${RECOVERY_CODE_SENDER:-dev}"
export RECOVERY_DEV_OUTBOX="${RECOVERY_DEV_OUTBOX:-$QA_HOME/recovery-outbox.jsonl}"

# Opens sealed payments (docs/design/sealed-pay.md): anvil #7, PUBLIC.
export SEAL_OPENER_KEY=0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356 # #7

if [ "$QA_TARGET" = celo-sepolia ]; then
  unset SEAL_OPENER_KEY # a dev key never opens payments on a public chain; keys.env may set one
  # Celo's public testnet: no anvil, no cheat codes, real 1 s blocks and fees.
  # The keys are TESTNET-ONLY, generated once per install by celo-sepolia.sh
  # into $QA_HOME/celo-sepolia/keys.env (mode 600, never committed).
  export CHAIN_ID=11142220
  export ANVIL_RPC="${CELO_SEPOLIA_RPC:-https://forno.celo-sepolia.celo-testnet.org}"  # the chain's RPC (name kept for the scripts)
  export QA_KEYS="$QA_HOME/celo-sepolia/keys.env"
  if [ -f "$QA_KEYS" ]; then
    set -a; source "$QA_KEYS"; set +a
    export BUNDLER_EXECUTOR_KEY="$EXECUTOR_KEY" BUNDLER_UTILITY_KEY="$UTILITY_KEY"
    QA_SARRAF_ADDRESS=$(cast wallet address --private-key "$SARRAF_KEY")
  fi
  export TWAB_WINDOW="${TWAB_WINDOW:-900}"   # 15-minute backing average (testnet only; mainnet is 7 days)
fi

mkdir -p "$QA_STATE" "$QA_LOGS" "$QA_WWW" "$QA_DEPLOYMENTS"

# Per-install secrets, generated once, never committed.
if [ ! -f "$QA_HOME/secrets.env" ]; then
  umask 077
  {
    echo "DIRECTORY_PEPPER=$(openssl rand -hex 32)"
    echo "DIRECTORY_ADMIN_TOKEN=$(openssl rand -hex 24)"
  } > "$QA_HOME/secrets.env"
fi
# Added later (toman names and cards, encrypted at rest): append once to older installs.
if ! grep -q '^TOMAN_DATA_KEY=' "$QA_HOME/secrets.env"; then
  # A hand-edited file may lack its last newline: never glue the key onto (and so
  # corrupt) the secret on the last line.
  ( umask 077; [ -z "$(tail -c1 "$QA_HOME/secrets.env" 2>/dev/null)" ] || echo >> "$QA_HOME/secrets.env"
    echo "TOMAN_DATA_KEY=$(openssl rand -hex 32)" >> "$QA_HOME/secrets.env" )
fi
# SARRAF_REQUEST_KEY encrypts what people send through the public /ask form (city,
# sarraf, contacts). Kept apart from TOMAN_DATA_KEY. Added later: appended once.
if ! grep -q '^SARRAF_REQUEST_KEY=' "$QA_HOME/secrets.env"; then
  ( umask 077; [ -z "$(tail -c1 "$QA_HOME/secrets.env" 2>/dev/null)" ] || echo >> "$QA_HOME/secrets.env"
    echo "SARRAF_REQUEST_KEY=$(openssl rand -hex 32)" >> "$QA_HOME/secrets.env" )
fi

# qa_send <cast send args…>: cast send that retries ONLY a stale-nonce refusal.
# Public RPCs (forno) load-balance over replicas that can lag a block, so a fresh
# nonce read may be stale; the refused tx was never sent, so a retry is safe.
qa_send() {
  local i err
  for i in 1 2 3 4 5 6; do
    if err=$(cast send "$@" --rpc-url "$ANVIL_RPC" 2>&1 >/dev/null); then sleep 1; return 0; fi
    case "$err" in *"nonce too low"*|*"already known"*|*"replacement transaction"*) sleep 3;; *) echo "$err" >&2; return 1;; esac
  done
  echo "$err" >&2; return 1
}
