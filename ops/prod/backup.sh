#!/usr/bin/env bash
# backup.sh <sqlite-db> <backup-dir> [keep-days=14] [extra path...]: consistent
# online backup of the indexer DB (sqlite .backup is safe while the indexer
# writes), gzip, prune old copies. Cron daily. The chain is the source of truth
# for balances; the DB holds what the chain does not: rates, ramp orders and their
# receipts. Waiting join requests are left out: the names in them are deleted when
# the sarraf answers, and a copy would keep them. After a restore people send
# theirs again.
# Extra paths (files or dirs, e.g. the sarraf profile store
# ~/dovizir-prod/sarraf-profiles.json and its ~/dovizir-prod/sarraf-logos/) are
# NOT in the DB: they go into files-<ts>.tar.gz, with paths relative to the
# DB's parent's parent (~/dovizir-prod), so `tar -xzf` there restores them.
# Restore: stop the indexer, gunzip -c indexer-<ts>.db.gz > state/indexer-42220.db.new,
# rm -f state/indexer-42220.db-wal state/indexer-42220.db-shm (or SQLite replays
# the old log over the copy), mv the .new file over state/indexer-42220.db,
# tar -xzf files-<ts>.tar.gz -C ~/dovizir-prod, start the indexer.
set -euo pipefail
# The copies hold what the DB holds (bank details, receipts, names, push
# subscriptions): owner-only, whatever umask cron starts us with.
umask 077
DB="$1"; DIR="$2"; KEEP="${3:-14}"; shift $(( $# < 3 ? $# : 3 ))
mkdir -p "$DIR"
chmod 700 "$DIR"
TS=$(date -u +%Y%m%dT%H%M%SZ)
OUT="$DIR/indexer-$TS.db"
node -e '
  const Database = require(process.argv[3]);
  const db = new Database(process.argv[1], { readonly: true });
  db.backup(process.argv[2]).then(() => {
    db.close();
    const copy = new Database(process.argv[2]);
    copy.pragma("journal_mode = DELETE"); // one file, nothing left in a WAL
    if (copy.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get("table", "join_requests")) {
      copy.exec("DELETE FROM join_requests; VACUUM");
    }
    copy.close();
  }).catch((e) => { console.error(e); process.exit(1); });
' "$DB" "$OUT" "$(dirname "$0")/../../services/indexer/node_modules/better-sqlite3"
gzip -9 "$OUT"
echo "backup: $OUT.gz ($(du -h "$OUT.gz" | cut -f1))"
if [ $# -gt 0 ]; then
  BASE="$(cd "$(dirname "$DB")/.." && pwd)"
  rel=()
  for p in "$@"; do
    [ -e "$p" ] || { echo "backup: skip missing $p"; continue; }
    a="$(cd "$(dirname "$p")" && pwd)/$(basename "$p")"
    case "$a" in "$BASE"/*) rel+=("${a#"$BASE"/}");; *) echo "backup: $p is outside $BASE"; exit 1;; esac
  done
  if [ ${#rel[@]} -gt 0 ]; then
    tar -czf "$DIR/files-$TS.tar.gz" -C "$BASE" "${rel[@]}"
    echo "backup: $DIR/files-$TS.tar.gz (${rel[*]})"
  fi
fi
find "$DIR" \( -name 'indexer-*.db.gz' -o -name 'files-*.tar.gz' \) -mtime +"$KEEP" -delete
