#!/usr/bin/env bash
# publish-spa.sh — build the SPA against the qa chain and publish it to the
# static root, ADDITIVELY (the Aug-29 lesson: `rsync --delete` 404'd the chunks
# of every open tab). Hashed assets go first, the shell (index.html, sw.js)
# last; assets older than 14 days are pruned.
set -euo pipefail
source "$(dirname "$0")/env.sh"
DEP="$QA_DEPLOYMENTS/$CHAIN_ID.env"
[ -f "$DEP" ] || { echo "FAIL: no $DEP — run deploy-v1.sh"; exit 1; }

cd "$REPO/apps/spa"
# Env comes ONLY from the qa deployment — a stray apps/spa/.env(.local) would
# silently point the build at another chain.
for f in .env .env.local .env.production .env.production.local; do
  [ -f "$f" ] && { echo "FAIL: apps/spa/$f exists and would leak into the qa build"; exit 1; }
done
(
  set -a; source "$DEP"; set +a
  # Dev-key demos only on the throwaway anvil; Celo Sepolia behaves like production.
  export NEXT_PUBLIC_CHAIN_ID="$CHAIN_ID" NEXT_PUBLIC_DEV_CHAIN=$([ "$QA_TARGET" = anvil ] && echo 1 || echo 0)
  export NEXT_PUBLIC_RPC_URL="$PUBLIC_ORIGIN/_rpc" NEXT_PUBLIC_INDEXER_URL=/_indexer
  export NEXT_PUBLIC_SARRAF_ADDRESSES="$QA_SARRAF_ADDRESS"
  # v1: passkey smart accounts through our own Alto, gas by DovizirPaymaster
  # (NEXT_PUBLIC_PAYMASTER_ADDRESS comes from the deployment env).
  export NEXT_PUBLIC_BUNDLER_URL="$PUBLIC_ORIGIN/_bundler/rpc"
  npx vite build --outDir "$QA_STATE/spa-dist" --emptyOutDir >"$QA_LOGS/spa-build.log" 2>&1
) || { tail -20 "$QA_LOGS/spa-build.log"; exit 1; }

D="$QA_STATE/spa-dist"
mkdir -p "$QA_WWW/assets" "$QA_WWW/logos"
rsync -a "$D/assets/" "$QA_WWW/assets/"
rsync -a --exclude assets "$D/" "$QA_WWW/"
cp -n /var/www/dovizir-spa/logos/*.svg "$QA_WWW/logos/" 2>/dev/null || true
find "$QA_WWW/assets" -type f -mtime +14 -delete
echo "published $(ls "$D/assets" | wc -l) assets → $QA_WWW"
