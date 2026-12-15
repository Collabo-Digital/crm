#!/usr/bin/env bash
# Run from the server directory of Collabo-Digital/crm on an isolated test machine.
set -euo pipefail
bundle="$(cd "$(dirname "$0")" && pwd)"
if [[ ! -x node_modules/.bin/prisma || ! -e dist/src/pos/pos-sale.service.js || ! -f ../client/app/lib/pos-cart.ts ]]
then
  echo "Run this from a built CRM server checkout with the client dependencies installed." >&2
  exit 1
fi
pgdata="$(mktemp -d)"
cleanup() {
 if [[ -f "$pgdata/data/postmaster.pid" ]]; then
  pg_ctl -D "$pgdata/data" -m fast -w stop
 fi
 rm -rf -- "$pgdata"
}
trap cleanup EXIT
export DATABASE_URL=postgresql://pos_test@127.0.0.1:57471/postgres
export DIRECT_URL="$DATABASE_URL"
initdb -D "$pgdata/data" -A trust -U pos_test -E UTF8 --locale=C > "$pgdata/init.log"
pg_ctl -D "$pgdata/data" -o "-p 57471 -h 127.0.0.1 -c unix_socket_directories=''" -l "$pgdata/server.log" -w start
node_modules/.bin/prisma migrate deploy > "$pgdata/migrate.log"
node "$bundle/posqa-suite.cjs"
