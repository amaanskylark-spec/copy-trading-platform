#!/usr/bin/env bash
# Apply migrations to the TEST database (TEST_DATABASE_URL from .env). Tests TRUNCATE this DB.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source .env; set +a
: "${TEST_DATABASE_URL:?TEST_DATABASE_URL is not set}"
cd packages/database && DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
