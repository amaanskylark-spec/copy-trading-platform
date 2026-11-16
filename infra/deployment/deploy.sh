#!/usr/bin/env bash
# Build and (re)deploy on the VPS. Run as the deploy user from /opt/copy-desk.
#   ./infra/deployment/deploy.sh
# Assumes: Node 20+, pnpm 9, PostgreSQL, Nginx, the systemd units and /etc/copy-desk/copy-desk.env installed.
set -euo pipefail
cd "$(dirname "$0")/../.."
ENV_FILE=${ENV_FILE:-/etc/copy-desk/copy-desk.env}
set -a; . "$ENV_FILE"; set +a

echo "▶ install"
pnpm install --frozen-lockfile
pnpm db:generate

echo "▶ typecheck + tests (PAPER/mocks only; needs TEST_DATABASE_URL)"
if [ -n "${TEST_DATABASE_URL:-}" ] && [ "${SKIP_TESTS:-0}" != "1" ]; then
  pnpm db:migrate:test
  pnpm test
fi

echo "▶ build"
(cd apps/api && pnpm build)
(cd apps/worker && pnpm build)
(cd apps/web && pnpm build)

echo "▶ backup before migrating"
BACKUP_DIR=${BACKUP_DIR:-/var/backups/copy-desk} ./infra/deployment/backup.sh

echo "▶ migrate"
(cd packages/database && npx prisma migrate deploy)

echo "▶ publish web"
sudo rsync -a --delete apps/web/dist/ /var/www/copy-desk/

echo "▶ restart services"
sudo systemctl restart copy-desk-api
sudo systemctl restart copy-desk-worker   # pauses LIVE configurations by design
if systemctl list-unit-files copy-desk-market.service >/dev/null 2>&1; then
  sudo systemctl restart copy-desk-market  # market data only; never affects copy trading
fi
sleep 5
curl -fsS http://127.0.0.1:4000/api/v1/readiness && echo
echo "✔ deployed. If you had LIVE configurations, review and re-activate them in the UI."
