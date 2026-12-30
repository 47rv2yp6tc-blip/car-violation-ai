# RoadLens AI

RoadLens AI uses Gemini for image observations and a separate official-rule lookup. The model does not determine legal citations or fine amounts.

## Rule database decision

The repository had no relational database or reusable legal-data access layer. `api/visitors.js` uses Upstash Redis for visitor counters only. Rules previously came from `data/penalty-rules.json`; its estimated amounts are not verified legal data and the file is now empty. It is no longer read by the API.

Supabase PostgreSQL was selected for a maintainable Vercel deployment:

| Option | Vercel compatibility and serverless connection | Free-plan limits | Maintenance | Backups | Expansion |
| --- | --- | --- | --- | --- | --- |
| Supabase PostgreSQL | REST over HTTPS for this app; pooled PostgreSQL connections for SQL clients | Project, storage, bandwidth, and inactivity limits vary by current plan | PostgreSQL, dashboard/SQL migrations, built-in REST | Provider backup/restore options vary by tier; `pg_dump` remains an operator-controlled option | Full PostgreSQL relations, indexes, functions, and conventional SQL tooling |
| Neon PostgreSQL | Serverless HTTP or pooled PostgreSQL connections | Compute, storage, branching, and restore limits vary by current plan | PostgreSQL with branching and SQL migrations | Restore history/point-in-time options depend on the current plan | Full PostgreSQL compatibility, branching, and serverless compute |
| Turso libSQL | HTTP or embedded-replica clients fit serverless runtimes | Database, storage, request, and replica quotas vary by current plan | Distributed SQLite/libSQL tooling and schema migrations | Provider backup/restore workflow and limits are plan-dependent | Replicas and distributed SQLite use cases; less PostgreSQL ecosystem compatibility |

Plan quotas and backup retention change over time; verify the provider's current plan before production use. Supabase is preferred here because the project needs relational joins, audit history, and a simple dependency-free REST integration rather than a long-lived database connection. Pricing pages could not be reached from this environment, so no exact free-tier quota is asserted.

## Database setup and secrets

The schema is in `supabase/migrations/202612300001_traffic_rules.sql`. Create a Supabase project, run the migration in its SQL editor or CLI, and configure these **Vercel Environment Variables**:

- `SUPABASE_URL`
- `SUPABASE_SECRET_KEY` (the Supabase `sb_secret_...` API key; server-side only)
- `GEMINI_API_KEY` (existing server-side setting)

Redeploy after setting variables. In Supabase Project Settings, copy the project URL into `SUPABASE_URL` and the Secret API key into `SUPABASE_SECRET_KEY`. The `sb_secret_...` key is sent only in the REST/RPC `apikey` header, never as a Bearer token. Keep it in Vercel Environment Variables; do not expose it to HTML, client JavaScript, static files, or logs. This repository does not create an external account or database, and no database credentials are included here. There is no direct-browser database access: RLS is enabled and database access uses the server-only key.

## Data model and verification

The migration creates:

- `traffic_rules`: canonical violation type, legal provision, official source, validity dates, and verification status.
- `penalty_ranges`: one range per rule, vehicle type, applicable-condition key, and effective date. Amounts may be `NULL`.
- `rule_sources`: government source metadata and check status.
- `rule_versions`: before/after JSON snapshots, effective date, and reason for each import.

Statuses are `verified`, `pending`, `unverified`, and `expired`. Database checks and the import tool reject a verified rule without its law, article, official source, effective date, and verification date. A verified penalty additionally needs both amounts, its official source, effective date, and verification date. The API rechecks dates and status at read time. It returns amounts only when both the rule and exact vehicle/condition penalty range are verified and currently effective; unknown, pending, unverified, expired, unconfigured, and unmatched data never become a zero-dollar fine.

`api/rules.js` provides `GET /api/rules?violationType=...&vehicleType=...&scenario=...`. `/api/analyze` sends the model's suspected type, vehicle, and scenario to the same data-access function. These are query hints, not legal findings. A database outage is reported separately, and no static JSON fallback is used.

## Official-data import

No official rules or penalty ranges have been imported or verified by this change. Existing `data/penalty-rules.json` figures were retired rather than re-certified. Government sources to consult include the Ministry of Justice Laws & Regulations Database (`https://law.moj.gov.tw/`), Ministry of Transportation and Communications (`https://www.motc.gov.tw/`), Directorate General of Highways (`https://www.thb.gov.tw/`), and National Police Agency (`https://www.npa.gov.tw/`).

After a human has checked the official text, vehicle, scenario, applicable penalty standard, and effective dates, prepare an import file with `rule`, `penalties`, `source`, a non-empty `changeReason`, and an explicit `snapshot_mode`. **This README intentionally contains no runnable rule-import payload or production import command:** the importer upserts by canonical violation type, so even a partial import can replace an existing rule's legal data or verification status.

Every import must explicitly set `snapshot_mode` to `partial` or `full`. A `partial` import only adds or updates the listed penalty ranges; omitted ranges are untouched. A `full` import treats `penalties` as the complete current set and marks omitted existing ranges `expired` without deleting history. Full imports with an empty `penalties` array require `"confirm_full_snapshot": true`; the RPC also requires it if the target rule already exists as verified. Use that confirmation only after checking the target database and complete penalty list. The schema stores one current row per violation type, so future-effective rule versions are rejected rather than replacing the current rule early.

An existing verified rule cannot be changed to `pending`, `unverified`, or `expired` unless the import explicitly includes `"allow_verified_downgrade": true`; the RPC enforces this independently of the CLI. Supply a meaningful `changeReason` for any authorized downgrade. All writes and before/after version snapshots run in the same database transaction; a failed row rolls back the import. The importer records rule, source, and penalty-range changes only when content changes. Source metadata changes also receive a version entry for each other rule referencing that source. Verified records require HTTPS `.gov.tw` sources. No automatic scraper or synchronization is configured because official source APIs and stable feeds have not been established.

The import tool currently accepts `red-light`, `parking`, `lane-line`, and `double-parking`; penalties must use the vehicle and scenario keys defined by the tool. Other violation types, including speeding, are not importable until their canonical mapping is deliberately added. Until a particular rule and scoped penalty range is verified and imported, the UI reports what matching data is missing and shows no formal amount.

## Checks

```sh
npm test
npm run build
```

### Local PostgreSQL integration test

The PostgreSQL integration suite applies the repository migration to a newly created, uniquely named local test database, reapplies it to check idempotence, runs RPC and permission checks inside a transaction, then drops the temporary database. It creates only missing local test roles and removes only roles it created. Test data uses synthetic `TEST ONLY` values and is rolled back. The runner requires a local Unix socket and a local PostgreSQL superuser; it refuses `DATABASE_URL`, Supabase credentials, TCP hosts, and libpq service definitions. It never reads `.env` files or uses Supabase settings.

With PostgreSQL installed and running locally, run it as the local PostgreSQL superuser (commonly `postgres`):

```sh
sudo -u postgres env -u DATABASE_URL -u SUPABASE_URL -u SUPABASE_SECRET_KEY bash scripts/test-traffic-rules-postgres.sh
```

The SQL suite covers role permissions and RPC execution, direct-write denial, future effective dates, full/partial snapshot behavior, explicit confirmation, verified-rule downgrade protection, rollback on failure, and cleanup. It does not connect to or alter a production database.
