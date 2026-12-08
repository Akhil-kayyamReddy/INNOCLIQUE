#!/usr/bin/env bash
# Creates the local PostgreSQL roles, databases and extensions for Innoclique.
# Run once as a PostgreSQL superuser (e.g. `sudo -u postgres bash scripts/setup-local-db.sh`).
# Safe to re-run. Passwords below are for LOCAL DEVELOPMENT ONLY.
set -euo pipefail

OWNER_PW="${OWNER_PW:-owner_dev_pw}"
APP_PW="${APP_PW:-app_dev_pw}"
PSQL="psql -v ON_ERROR_STOP=1 -q"

$PSQL <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'innoclique_owner') THEN
    CREATE ROLE innoclique_owner LOGIN PASSWORD '${OWNER_PW}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'innoclique_app') THEN
    -- NOSUPERUSER + NOBYPASSRLS: row-level security is enforced for the API.
    CREATE ROLE innoclique_app LOGIN PASSWORD '${APP_PW}' NOSUPERUSER NOBYPASSRLS;
  END IF;
END
\$\$;
SQL

for DB in innoclique innoclique_test; do
  if ! $PSQL -tAc "SELECT 1 FROM pg_database WHERE datname = '${DB}'" | grep -q 1; then
    $PSQL -c "CREATE DATABASE ${DB} OWNER innoclique_owner"
  fi
  # Extensions need superuser for pgvector; create them here so migrations can skip them.
  $PSQL -d "$DB" -c "CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS citext; CREATE EXTENSION IF NOT EXISTS btree_gist; CREATE EXTENSION IF NOT EXISTS vector;"
  $PSQL -d "$DB" -c "GRANT ALL ON SCHEMA public TO innoclique_owner;"
done

echo "Local databases ready: innoclique, innoclique_test (owner: innoclique_owner, app: innoclique_app)"
