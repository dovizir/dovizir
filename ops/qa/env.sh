# shellcheck shell=bash
# Shared settings for the qa stack. Sourced by stack.sh / deploy-local.sh.
#
# Topology (qa.dovizir.com, main Caddy is root-owned and routes):
#   /_indexer/* → :4000 indexer      /_rpc → :8545 rpc-guard → :8645 anvil
#   everything else → :3000 static SPA (our own user-level caddy)
# Everything runs as the unprivileged user; state lives in $QA_HOME.

export REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
export QA_HOME="${QA_HOME:-$HOME/dovizir-qa}"
export QA_STATE="$QA_HOME/state" QA_LOGS="$QA_HOME/logs" QA_WWW="$QA_HOME/www"
export QA_DEPLOYMENTS="$QA_HOME/deployments"
export PATH="$HOME/.foundry/bin:$PATH"

export CHAIN_ID=31337                       # the qa chain's OWN id — never 84532
export ANVIL_PORT="${ANVIL_PORT:-8645}"     # private: operators + bundler only
export GUARD_PORT="${GUARD_PORT:-8545}"     # public via Caddy /_rpc
export INDEXER_PORT="${INDEXER_PORT:-4000}"
export WEB_PORT="${WEB_PORT:-3000}"
export ANVIL_RPC="http://127.0.0.1:$ANVIL_PORT"
export PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-https://qa.dovizir.com}"

# Anvil's deterministic dev keys (PUBLIC — never use outside a dev chain).
export DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80

mkdir -p "$QA_STATE" "$QA_LOGS" "$QA_WWW" "$QA_DEPLOYMENTS"

# Per-install secrets, generated once, never committed.
if [ ! -f "$QA_HOME/secrets.env" ]; then
  umask 077
  {
    echo "DIRECTORY_PEPPER=$(openssl rand -hex 32)"
    echo "DIRECTORY_ADMIN_TOKEN=$(openssl rand -hex 24)"
  } > "$QA_HOME/secrets.env"
fi
