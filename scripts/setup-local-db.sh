#!/usr/bin/env bash
# One-command local database setup (Debian/Ubuntu). Safe to re-run.
#   ./scripts/setup-local-db.sh            # install PostgreSQL if missing, create role + DBs, migrate, seed demo
#   SEED_DEMO=0 ./scripts/setup-local-db.sh
# Reads DATABASE_URL and TEST_DATABASE_URL from .env (user, password, host, port and DB names come from there).
# Not for Supabase — see docs/DATABASE_AND_ACCOUNTS_SETUP.md, Part 2B.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "No .env — run: cp .env.example .env  (and fill in the secrets)"; exit 1; }
set -a; . ./.env; set +a
: "${DATABASE_URL:?DATABASE_URL missing in .env}"
PG_VERSION=${PG_VERSION:-17}

parse() { # postgresql://user:pass@host:port/db?x → "user pass host port db"
  node -e 'const u=new URL(process.argv[1]);console.log([decodeURIComponent(u.username),decodeURIComponent(u.password),u.hostname,u.port||5432,u.pathname.slice(1)].join(" "))' "$1"
}
read -r DB_USER DB_PASS DB_HOST DB_PORT DB_NAME <<<"$(parse "$DATABASE_URL")"
TEST_DB=""
if [ -n "${TEST_DATABASE_URL:-}" ]; then read -r _ _ _ _ TEST_DB <<<"$(parse "$TEST_DATABASE_URL")"; fi
case "$DB_HOST" in localhost|127.0.0.1|::1) ;; *) echo "DATABASE_URL host is $DB_HOST (not local). This script only sets up a local server."; exit 1;; esac

echo "▶ PostgreSQL"
if ! command -v pg_ctlcluster >/dev/null 2>&1 || [ ! -d "/usr/lib/postgresql/$PG_VERSION" ]; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "postgresql-$PG_VERSION" >/dev/null
fi
sudo pg_ctlcluster "$PG_VERSION" main start 2>/dev/null || true
pg_lsclusters | grep -q "online" || { echo "PostgreSQL did not start"; exit 1; }

echo "▶ role '$DB_USER' and databases"
sudo -u postgres psql -v ON_ERROR_STOP=1 -q -v u="$DB_USER" -v p="$DB_PASS" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN CREATEDB PASSWORD %L', :'u', :'p')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'u') \gexec
SELECT format('ALTER ROLE %I PASSWORD %L', :'u', :'p') \gexec
SQL
for d in "$DB_NAME" $TEST_DB; do
  sudo -u postgres psql -Atqc "SELECT 1 FROM pg_database WHERE datname='$d'" | grep -q 1 || sudo -u postgres createdb -O "$DB_USER" "$d"
  echo "  ✓ $d"
done

echo "▶ pnpm + dependencies"
command -v pnpm >/dev/null 2>&1 || sudo npm i -g pnpm@9.15.9 >/dev/null
[ -d node_modules ] || pnpm install --frozen-lockfile
pnpm db:generate >/dev/null

echo "▶ migrations"
pnpm db:migrate | grep -E "applied|No pending" || true
[ -n "$TEST_DB" ] && pnpm db:migrate:test | grep -E "applied|No pending" || true

if [ "${SEED_DEMO:-1}" = "1" ]; then
  echo "▶ demo data (paper accounts only)"
  pnpm db:seed:demo | tail -1
fi
echo "✔ database ready: $DB_NAME${TEST_DB:+ (+ $TEST_DB for tests)}"
