#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
migration="$repo_root/supabase/migrations/202612300001_traffic_rules.sql"
integration_sql="$repo_root/tests/traffic-rules.postgres.sql"

fail() {
  printf 'PostgreSQL integration test refused: %s\n' "$1" >&2
  exit 2
}

[[ -n "${DATABASE_URL:-}" ]] && fail 'DATABASE_URL is set; this runner accepts only a local Unix socket.'
[[ -n "${SUPABASE_URL:-}" ]] && fail 'SUPABASE_URL is set; unset cloud database settings before running.'
[[ -n "${SUPABASE_SERVICE_ROLE_KEY:-}" ]] && fail 'SUPABASE_SERVICE_ROLE_KEY is set; unset cloud credentials before running.'
[[ -n "${PGHOSTADDR:-}" ]] && fail 'PGHOSTADDR is set; TCP connections are not allowed.'
[[ -n "${PGSERVICE:-}" || -n "${PGSERVICEFILE:-}" ]] && fail 'libpq service settings are not allowed.'

if [[ -n "${PGHOST:-}" && "$PGHOST" != /* ]]; then
  fail 'PGHOST must be an absolute local Unix-socket directory, not a hostname.'
fi
export PGHOST="${PGHOST:-/var/run/postgresql}"
export PGUSER="${PGUSER:-$(id -un)}"

for command in psql createdb dropdb; do
  command -v "$command" >/dev/null 2>&1 || fail "$command is required."
done
[[ -r "$migration" ]] || fail "Migration not found: $migration"
[[ -r "$integration_sql" ]] || fail "Integration SQL not found: $integration_sql"

psql_admin() {
  psql --no-psqlrc --quiet --set=ON_ERROR_STOP=1 --dbname=postgres "$@"
}

is_superuser="$(psql_admin --tuples-only --no-align --command \
  'SELECT rolsuper FROM pg_roles WHERE rolname = current_user')"
[[ "$is_superuser" == "t" ]] || fail 'run as a local PostgreSQL superuser (for example, the postgres OS user).'

test_db="roadlens_rules_it_$$"
db_created=0
created_anon=0
created_authenticated=0
created_service_role=0

cleanup() {
  exit_code=$?
  trap - EXIT
  if (( db_created )); then
    dropdb --if-exists "$test_db" || printf 'Warning: could not drop test database %s\n' "$test_db" >&2
  fi
  if (( created_service_role || created_authenticated || created_anon )); then
    psql_admin --command "
      $(if (( created_service_role )); then printf 'DROP ROLE service_role;'; fi)
      $(if (( created_authenticated )); then printf 'DROP ROLE authenticated;'; fi)
      $(if (( created_anon )); then printf 'DROP ROLE anon;'; fi)
    " >/dev/null || printf 'Warning: could not drop test roles created by this run\n' >&2
  fi
  exit "$exit_code"
}
trap cleanup EXIT

role_state="$(psql_admin --tuples-only --no-align --field-separator='|' --command "
  SELECT
    EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon'),
    EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated'),
    EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role'),
    coalesce((SELECT rolbypassrls AND NOT rolsuper FROM pg_roles WHERE rolname = 'service_role'), false)
")"
IFS='|' read -r has_anon has_authenticated has_service_role usable_service_role <<< "$role_state"
if [[ "$has_service_role" == "t" && "$usable_service_role" != "t" ]]; then
  fail 'existing service_role must have BYPASSRLS and must not be a superuser; no role attributes were changed.'
fi

if [[ "$has_anon" != "t" ]]; then
  psql_admin --command 'CREATE ROLE anon NOLOGIN' >/dev/null
  created_anon=1
fi
if [[ "$has_authenticated" != "t" ]]; then
  psql_admin --command 'CREATE ROLE authenticated NOLOGIN' >/dev/null
  created_authenticated=1
fi
if [[ "$has_service_role" != "t" ]]; then
  psql_admin --command 'CREATE ROLE service_role NOLOGIN BYPASSRLS' >/dev/null
  created_service_role=1
fi

database_exists="$(psql_admin --tuples-only --no-align --command \
  "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = '$test_db')")"
[[ "$database_exists" == "f" ]] || fail "refusing to reuse existing database $test_db."
createdb "$test_db"
db_created=1

printf 'Applying migration to isolated local database %s...\n' "$test_db"
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname="$test_db" --file="$migration"
printf 'Reapplying migration to verify idempotence...\n'
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname="$test_db" --file="$migration"
printf 'Running PostgreSQL RPC integration cases...\n'
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname="$test_db" --file="$integration_sql"
printf 'PostgreSQL integration tests passed; temporary database will be removed.\n'
