#!/usr/bin/env bash
# publish-spa.sh — build the SPA for PRODUCTION (Celo 42220) and publish it to
# $PROD_WWW additively, as ops/qa/publish-spa.sh does: hashed assets first, the
# shell (index.html, sw.js) last, assets older than 14 days pruned.
# Every URL the bundle calls is same-origin under $PROD_ORIGIN; the paid RPC's
# key never enters the bundle (the app reads through $PROD_ORIGIN/_rpc).
set -euo pipefail
source "$(dirname "$0")/env.sh"
DEP="$PROD_DEPLOYMENTS/$CHAIN_ID.env"
[ -f "$DEP" ] || { echo "FAIL: no $DEP — copy packages/contracts/deployments/$CHAIN_ID.env there"; exit 1; }

cd "$REPO/apps/spa"
for f in .env .env.local .env.production .env.production.local; do
  [ -f "$f" ] && { echo "FAIL: apps/spa/$f exists and would leak into the prod build"; exit 1; }
done
(
  set -a; source "$DEP"; set +a
  export NEXT_PUBLIC_CHAIN_ID="$CHAIN_ID" NEXT_PUBLIC_DEV_CHAIN=0
  export NEXT_PUBLIC_RPC_URL="$PROD_ORIGIN/_rpc" NEXT_PUBLIC_INDEXER_URL=/_indexer
  export NEXT_PUBLIC_BUNDLER_URL="$PROD_ORIGIN/_bundler/rpc"
  export NEXT_PUBLIC_SARRAF_ADDRESSES="$SARRAF_ADDRESSES"
  npx vite build --outDir "$PROD_STATE/spa-dist" --emptyOutDir >"$PROD_LOGS/spa-build.log" 2>&1
) || { tail -20 "$PROD_LOGS/spa-build.log"; exit 1; }

D="$PROD_STATE/spa-dist"
# Belt and braces: no RPC credential may ship. Refuse if the bundle contains
# the paid RPC's host (anything but the proxy).
if [ -n "${RPC_URL:-}" ]; then
  host=$(printf '%s' "$RPC_URL" | sed -E 's#^[a-z]+://([^/:]+).*#\1#')
  case "$host" in 127.0.0.1|localhost) ;; *)
    if grep -rqF "$host" "$D"; then echo "FAIL: the bundle contains the RPC host $host — refusing to publish"; exit 1; fi;;
  esac
fi
mkdir -p "$PROD_WWW/assets" "$PROD_WWW/logos"
rsync -a "$D/assets/" "$PROD_WWW/assets/"
rsync -a --exclude assets "$D/" "$PROD_WWW/"
find "$PROD_WWW/assets" -type f -mtime +14 -delete
echo "published $(ls "$D/assets" | wc -l) assets → $PROD_WWW (origin $PROD_ORIGIN)"
