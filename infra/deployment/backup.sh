#!/usr/bin/env bash
# PostgreSQL backup (custom format, compressed) with retention.
#   DATABASE_URL=... BACKUP_DIR=/var/backups/copy-desk RETENTION_DAYS=30 ./backup.sh
#   BACKUP_SCHEMA=public ./backup.sh   # Supabase: dump only the app's schema, not Supabase's internal ones
# Copy backups off the server (e.g. rclone/restic to object storage). A backup on the same disk is not a backup.
# The CREDENTIALS_ENCRYPTION_KEY is NOT in the dump; store it separately (password manager).
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR=${BACKUP_DIR:-/var/backups/copy-desk}
RETENTION_DAYS=${RETENTION_DAYS:-30}
mkdir -p "$BACKUP_DIR"
umask 077
URL=${DATABASE_URL%%\?*}   # strip ?schema=public (pg_dump does not accept it)
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT="$BACKUP_DIR/copydesk-$STAMP.dump"
pg_dump --format=custom --compress=9 --no-owner --no-privileges ${BACKUP_SCHEMA:+--schema="$BACKUP_SCHEMA"} --dbname="$URL" --file="$OUT.partial"
mv "$OUT.partial" "$OUT"
pg_restore --list "$OUT" > /dev/null   # sanity check: archive is readable
sha256sum "$OUT" > "$OUT.sha256"
find "$BACKUP_DIR" -name 'copydesk-*.dump*' -mtime +"$RETENTION_DAYS" -delete
echo "backup ok: $OUT ($(du -h "$OUT" | cut -f1))"
