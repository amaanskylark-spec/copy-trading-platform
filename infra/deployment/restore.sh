#!/usr/bin/env bash
# Restore a backup into a database.
#   ./restore.sh /var/backups/copy-desk/copydesk-20261012T104500Z.dump postgresql://copytrader:...@localhost:5432/copytrader_restore
#
# Restore procedure (see README "Recovery"):
#   1. sudo systemctl stop copy-desk-worker copy-desk-api      # nothing may trade during a restore
#   2. ./restore.sh <dump> <target-db-url>                     # restore into an EMPTY database
#   3. point DATABASE_URL at it (or rename databases), run `pnpm db:migrate`
#   4. sudo systemctl start copy-desk-api copy-desk-worker
#   5. The worker pauses LIVE configurations on start. Before re-activating, compare the
#      Orders page with each broker's order book: orders placed after the backup was taken
#      are NOT in the restored database, and the worker will baseline (not copy) existing master orders.
set -euo pipefail
DUMP=${1:?usage: restore.sh <dump-file> <target-database-url>}
TARGET=${2:?usage: restore.sh <dump-file> <target-database-url>}
TARGET=${TARGET%%\?*}
if [ -f "$DUMP.sha256" ]; then sha256sum -c "$DUMP.sha256"; fi
TABLES=$(psql "$TARGET" -Atc "select count(*) from information_schema.tables where table_schema='public'")
if [ "$TABLES" != "0" ]; then
  echo "Refusing to restore: target database is not empty ($TABLES tables). Create a fresh database first." >&2
  exit 1
fi
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$TARGET" "$DUMP"
psql "$TARGET" -Atc "select 'restored: ' || (select count(*) from copy_tasks) || ' copy tasks, ' || (select count(*) from audit_logs) || ' audit rows'"
