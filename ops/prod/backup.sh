#!/usr/bin/env bash
# backup.sh <sqlite-db> <backup-dir> [keep-days=14] — consistent online backup
# of the indexer DB (sqlite .backup is safe while the indexer writes), gzip,
# prune old copies. Cron daily. The chain is the source of truth for balances;
# the DB holds what the chain does not: join requests, rates, ramp orders.
set -euo pipefail
DB="$1"; DIR="$2"; KEEP="${3:-14}"
mkdir -p "$DIR"
OUT="$DIR/indexer-$(date -u +%Y%m%dT%H%M%SZ).db"
node -e '
  const Database = require(process.argv[3]);
  const db = new Database(process.argv[1], { readonly: true });
  db.backup(process.argv[2]).then(() => db.close()).catch((e) => { console.error(e); process.exit(1); });
' "$DB" "$OUT" "$(dirname "$0")/../../services/indexer/node_modules/better-sqlite3"
gzip -9 "$OUT"
find "$DIR" -name 'indexer-*.db.gz' -mtime +"$KEEP" -delete
echo "backup: $OUT.gz ($(du -h "$OUT.gz" | cut -f1))"
