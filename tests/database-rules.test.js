import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import rulesHandler, { lookupRule, resolveRuleCode } from '../api/rules.js';
import { attachOfficialRules, normalizeResult } from '../api/analyze.js';
import { validateImport } from '../scripts/import-traffic-rules.js';

const verifiedRule = {
  id: 'r1',
  violation_type: 'red-light',
  violation_name: '疑似闖紅燈',
  description: '',
  law_name: '道路交通管理處罰條例',
  article_number: '53',
  paragraph: null,
  item: null,
  official_source_url: 'https://law.moj.gov.tw/example',
  source_authority: '法務部',
  effective_date: '2025-01-01',
  expiration_date: null,
  last_verified_at: '2025-01-01T00:00:00Z',
  verification_status: 'verified',
  source: {
    source_name: '全國法規資料庫',
    source_url: 'https://law.moj.gov.tw/example',
    last_checked_at: '2025-01-01T00:00:00Z',
    verification_status: 'verified',
  },
  penalty_ranges: [{
    vehicle_type: 'car',
    applicable_condition: 'red-light-general',
    fine_min: 1000,
    fine_max: 2000,
    official_source_url: 'https://law.moj.gov.tw/penalty',
    effective_date: '2025-01-01',
    expiration_date: null,
    last_verified_at: '2025-01-01T00:00:00Z',
    verification_status: 'verified',
  }],
};

const databaseStates = new WeakMap();

async function withMockDatabase(t, rows, options = {}) {
  if (!databaseStates.has(t)) {
    databaseStates.set(t, {
      fetch: globalThis.fetch,
      url: process.env.SUPABASE_URL,
      key: process.env.SUPABASE_SECRET_KEY,
    });
    t.after(() => {
      const previous = databaseStates.get(t);
      globalThis.fetch = previous.fetch;
      if (previous.url === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = previous.url;
      if (previous.key === undefined) delete process.env.SUPABASE_SECRET_KEY;
      else process.env.SUPABASE_SECRET_KEY = previous.key;
    });
  }
  process.env.SUPABASE_URL = 'https://db.example';
  process.env.SUPABASE_SECRET_KEY = 'test-only-secret';
  globalThis.fetch = options.fail
    ? async () => { throw new Error('network failure'); }
    : async (url, init) => {
      assert.match(String(url), /traffic_rules\?/);
      assert.equal(init.headers.apikey, 'test-only-secret');
      assert.equal(init.headers.Authorization, undefined);
      return new Response(JSON.stringify(rows), { status: 200 });
    };
}

test('returns an effective verified rule and only the exact vehicle/scenario range', async (t) => {
  await withMockDatabase(t, [verifiedRule]);
  const result = await lookupRule('red-light', 'car', 'red-light-general');
  assert.equal(result.status, 'verified');
  assert.equal(result.rule.articleNumber, '53');
  assert.equal(result.fineMin, 1000);
  assert.equal(result.fineMax, 2000);
  assert.equal((await lookupRule('red-light', 'motorcycle', 'red-light-general')).fineMin, null);
  assert.equal((await lookupRule('red-light', 'car', 'red-light-turn')).fineMax, null);
});

test('missing rules and null ranges return explicit no-fine states', async (t) => {
  await withMockDatabase(t, []);
  const missing = await lookupRule('speeding', 'car', 'speeding-general');
  assert.equal(missing.status, 'insufficient_official_data');
  assert.equal(missing.rule, null);
  assert.equal(missing.fineMin, null);

  await withMockDatabase(t, [{
    ...verifiedRule,
    penalty_ranges: [{ ...verifiedRule.penalty_ranges[0], fine_min: null, fine_max: null }],
  }]);
  const nullRange = await lookupRule('red-light', 'car', 'red-light-general');
  assert.equal(nullRange.fineMin, null);
  assert.equal(nullRange.fineMax, null);
});

test('pending, unverified, and expired rules never provide amounts', async (t) => {
  await withMockDatabase(t, [{ ...verifiedRule, verification_status: 'pending' }]);
  assert.equal((await lookupRule('red-light', 'car', 'red-light-general')).status, 'pending');

  await withMockDatabase(t, [{ ...verifiedRule, verification_status: 'unverified' }]);
  assert.equal((await lookupRule('red-light', 'car', 'red-light-general')).status, 'unverified');

  await withMockDatabase(t, [{
    ...verifiedRule,
    verification_status: 'expired',
    expiration_date: '2020-01-01',
  }]);
  const expired = await lookupRule('red-light', 'car', 'red-light-general');
  assert.equal(expired.status, 'expired');
  assert.equal(expired.fineMin, null);
});

test('missing source, effective date, vehicle, scenario, and null amount never verify a fine', async (t) => {
  await withMockDatabase(t, [{ ...verifiedRule, source: null }]);
  const noSource = await lookupRule('red-light', 'car', 'red-light-general');
  assert.equal(noSource.status, 'unverified');
  assert.equal(noSource.fineMin, null);
  assert.ok(noSource.missing.includes('已查證的官方條文來源'));

  await withMockDatabase(t, [{ ...verifiedRule, effective_date: null }]);
  const noEffectiveDate = await lookupRule('red-light', 'car', 'red-light-general');
  assert.equal(noEffectiveDate.status, 'unverified');
  assert.ok(noEffectiveDate.missing.includes('生效日期'));

  await withMockDatabase(t, [verifiedRule]);
  assert.equal((await lookupRule('red-light', 'unknown', 'red-light-general')).fineMin, null);
  assert.equal((await lookupRule('red-light', 'car', '')).fineMin, null);
  assert.equal((await lookupRule('red-light', 'car', 'red-light-general')).fineMin, 1000);
});

test('only the latest applicable range is used; a pending newer range blocks older amounts', async (t) => {
  const newerPending = {
    ...verifiedRule.penalty_ranges[0],
    effective_date: '2026-01-01',
    verification_status: 'pending',
    fine_min: null,
    fine_max: null,
  };
  await withMockDatabase(t, [{
    ...verifiedRule,
    penalty_ranges: [verifiedRule.penalty_ranges[0], newerPending],
  }]);
  const result = await lookupRule('red-light', 'car', 'red-light-general');
  assert.equal(result.status, 'pending');
  assert.equal(result.fineMin, null);
});

test('analysis reports a database outage distinctly and never falls back to JSON amounts', async (t) => {
  await withMockDatabase(t, [], { fail: true });
  const result = await attachOfficialRules(normalizeResult({ violations: [{
    violation_code: 'red-light', violation: '疑似闖紅燈', confidence: 90,
    vehicle_type: 'car', subcode: 'red-light-general',
  }] }));
  assert.equal(result.violations[0].rule_lookup_status, 'database_unavailable');
  assert.equal(result.violations[0].fine_min, null);
  assert.equal(result.estimated_fine_min, null);
});

test('human review and unsupported model types cannot produce a formal fine result', async (t) => {
  await withMockDatabase(t, [verifiedRule]);
  const uncertain = await attachOfficialRules(normalizeResult({ violations: [{
    violation_code: 'red-light', violation: '疑似闖紅燈', confidence: 90,
    vehicle_type: 'car', subcode: 'red-light-general', needs_human_review: true,
  }] }));
  assert.equal(uncertain.violations[0].fine_status, 'human_review_required');
  assert.equal(uncertain.violations[0].fine_min, null);
  assert.equal(uncertain.estimated_fine_min, null);

  const unsupported = await attachOfficialRules(normalizeResult({ violations: [{
    violation_code: 'speeding', violation: '疑似超速', confidence: 90,
  }] }));
  assert.equal(unsupported.violations[0].violation_code, 'unknown');
  assert.equal(unsupported.violations[0].rule_lookup_status, 'unsupported_violation_type');
  assert.equal(unsupported.violations[0].fine_min, null);
  assert.equal(resolveRuleCode('speeding'), null);
  assert.equal(resolveRuleCode('red-light'), 'red-light');
});

test('rules endpoint distinguishes missing configuration, no match, and connection failure', async (t) => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldKey = process.env.SUPABASE_SECRET_KEY;
  const oldFetch = globalThis.fetch;
  const response = () => ({
    statusCode: null,
    body: null,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });
  t.after(() => {
    if (oldUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = oldUrl;
    if (oldKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = oldKey;
    globalThis.fetch = oldFetch;
  });

  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  let res = response();
  await rulesHandler({ method: 'GET', query: { violationType: 'red-light' } }, res);
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /尚未設定/);

  process.env.SUPABASE_URL = 'https://db.example';
  process.env.SUPABASE_SECRET_KEY = 'test-only-secret';
  globalThis.fetch = async () => new Response('[]', { status: 200 });
  res = response();
  await rulesHandler({ method: 'GET', query: { violationType: 'red-light' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'insufficient_official_data');
  assert.equal(res.body.fineMin, null);

  globalThis.fetch = async () => { throw new Error('connection details must not escape'); };
  res = response();
  await rulesHandler({ method: 'GET', query: { violationType: 'red-light' } }, res);
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /無法連線/);
  assert.doesNotMatch(JSON.stringify(res.body), /connection details|db\.example|test-only-secret/);

  res = response();
  await rulesHandler({ method: 'POST', query: { violationType: 'red-light' } }, res);
  assert.equal(res.statusCode, 405);
});

test('import validation and migration preserve atomic, idempotent audited writes', async () => {
  const unverified = {
    rule: { violation_type: 'red-light', violation_name: '待查證', verification_status: 'unverified' },
    snapshotMode: 'partial',
    penalties: [],
    source: {},
    changeReason: 'Initial pending research',
  };
  assert.doesNotThrow(() => validateImport(unverified));
  assert.throws(() => validateImport({
    rule: unverified.rule,
    source: {},
    changeReason: unverified.changeReason,
  }), /penalties must be an array/);
  assert.throws(() => validateImport({
    ...unverified,
    rule: { ...unverified.rule, verification_status: 'verified' },
  }), /Verified rules require/);
  assert.throws(() => validateImport({
    ...unverified,
    snapshotMode: 'full',
  }), /requires confirm_full_snapshot/);
  assert.doesNotThrow(() => validateImport({
    ...unverified,
    snapshotMode: 'full',
    confirmFullSnapshot: true,
  }));
  assert.doesNotThrow(() => validateImport({
    ...unverified,
    allowVerifiedDowngrade: true,
  }));
  assert.throws(() => validateImport({
    ...unverified,
    rule: { ...unverified.rule, verification_status: 'verified' },
    allowVerifiedDowngrade: true,
  }), /only be used when setting a non-verified status/);
  assert.throws(() => validateImport({
    ...unverified,
    snapshotMode: 'partial',
    confirmFullSnapshot: true,
  }), /only be used with snapshot_mode/);
  assert.throws(() => validateImport({
    ...unverified,
    rule: {
      ...unverified.rule,
      effective_date: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    },
  }), /單一現行規則結構，不支援預先匯入未來生效版本/);
  assert.throws(() => validateImport({
    ...unverified,
    snapshotMode: undefined,
  }), /snapshot_mode must be explicitly set/);
  assert.throws(() => validateImport({
    ...unverified,
    source: { source_url: 'https://law.moj.gov.tw@evil.example/' },
  }), /government domain/);

  const migration = await readFile(new URL('../supabase/migrations/202612300001_traffic_rules.sql', import.meta.url), 'utf8');
  const importer = await readFile(new URL('../scripts/import-traffic-rules.js', import.meta.url), 'utf8');
  const envExample = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(migration, /create or replace function public\.import_traffic_rule/);
  assert.match(migration, /p_snapshot_mode text,\s*p_confirm_full_snapshot boolean,\s*p_allow_verified_downgrade boolean/s);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /if v_previous_value is distinct from v_current_value/);
  assert.match(migration, /'source', to_jsonb\(s\)/);
  assert.match(migration, /'source', v_previous_source/);
  assert.match(migration, /'source', v_current_source/);
  assert.match(migration, /v_previous_source is distinct from v_current_source/);
  assert.match(migration, /rule_id uuid not null references public\.traffic_rules\(id\),/);
  const fullSnapshotBlock = migration.match(/if p_snapshot_mode = 'full' then([\s\S]*?)end if;/);
  assert.ok(fullSnapshotBlock, 'only full snapshot mode should enter the expiration block');
  assert.match(fullSnapshotBlock[1], /update penalty_ranges old_range/);
  assert.match(fullSnapshotBlock[1], /set verification_status = 'expired'/);
  assert.match(fullSnapshotBlock[1], /not exists \(\s*select 1\s*from jsonb_array_elements\(p_penalties\) incoming/s);
  assert.match(migration, /p_snapshot_mode is null or p_snapshot_mode not in \('full', 'partial'\)/);
  assert.match(migration, /full snapshot requires confirm_full_snapshot/);
  assert.match(migration, /p_snapshot_mode = 'full' and \(\s*jsonb_array_length\(p_penalties\) = 0 or exists[\s\S]*?existing_rule\.verification_status = 'verified'[\s\S]*?\) and not coalesce\(p_confirm_full_snapshot, false\)/);
  assert.match(migration, /v_status <> 'verified' and not coalesce\(p_allow_verified_downgrade, false\)[\s\S]*?existing_rule\.verification_status = 'verified'[\s\S]*?downgrading an existing verified rule requires allow_verified_downgrade/);
  assert.match(migration, /v_import_effective_date > current_date[\s\S]*?不支援預先匯入未來生效版本/);
  assert.match(migration, /drop function if exists public\.import_traffic_rule\(jsonb, jsonb, jsonb, text\)/);
  assert.match(migration, /drop function if exists public\.import_traffic_rule\(jsonb, jsonb, jsonb, text, text, boolean\)/);
  assert.match(migration, /revoke all on public\.rule_sources, public\.traffic_rules, public\.penalty_ranges, public\.rule_versions from service_role/);
  assert.doesNotMatch(migration, /grant\s+(?:insert|update|all).*to service_role/i);
  assert.doesNotMatch(migration, /delete\s+from\s+penalty_ranges/i);
  assert.match(importer, /rpc\/import_traffic_rule/);
  assert.match(importer, /process\.env\.SUPABASE_SECRET_KEY/);
  assert.match(importer, /apikey: key/);
  assert.doesNotMatch(importer, /Authorization\s*:/);
  assert.doesNotMatch(importer, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(importer, /p_snapshot_mode: snapshotMode/);
  assert.match(importer, /p_allow_verified_downgrade: allowVerifiedDowngrade === true/);
  assert.doesNotMatch(importer, /response\.text\(\)|console\.(?:log|error)\([^)]*\bkey\b/i);
});

test('migration prevents duplicate rule/source/range data and browser writes', async () => {
  const migration = await readFile(new URL('../supabase/migrations/202612300001_traffic_rules.sql', import.meta.url), 'utf8');
  const page = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const envExample = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  const retiredJson = await readFile(new URL('../data/penalty-rules.json', import.meta.url), 'utf8');
  assert.match(migration, /violation_type text not null unique/);
  assert.match(migration, /source_url text not null unique/);
  assert.match(migration, /create unique index if not exists penalty_ranges_natural_key/);
  assert.match(migration, /revoke all on public\.rule_sources, public\.traffic_rules, public\.penalty_ranges, public\.rule_versions from anon, authenticated/);
  assert.match(migration, /grant select on public\.rule_sources, public\.traffic_rules, public\.penalty_ranges, public\.rule_versions to service_role/);
  assert.match(migration, /grant execute on function public\.import_traffic_rule\(jsonb, jsonb, jsonb, text, text, boolean, boolean\) to service_role/);
  assert.doesNotMatch(migration, /grant\s+(?:insert|update).*to service_role/i);
  assert.doesNotMatch(page, /SUPABASE_SERVICE_ROLE_KEY|SUPABASE_URL/);
  assert.match(envExample, /^SUPABASE_SECRET_KEY=/m);
  assert.doesNotMatch(envExample, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.deepEqual(JSON.parse(retiredJson), []);
});

test('README avoids executable rule payloads that could overwrite existing records', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /intentionally contains no runnable rule-import payload or production import command/);
  assert.doesNotMatch(readme, /```json[\s\S]*?violation_type/);
  assert.match(readme, /allow_verified_downgrade/);
  assert.match(readme, /scripts\/test-traffic-rules-postgres\.sh/);
});

test('PostgreSQL integration runner is local-only and cleans its temporary database', async () => {
  const runner = await readFile(new URL('../scripts/test-traffic-rules-postgres.sh', import.meta.url), 'utf8');
  const sql = await readFile(new URL('./traffic-rules.postgres.sql', import.meta.url), 'utf8');
  assert.match(runner, /DATABASE_URL/);
  assert.match(runner, /SUPABASE_SECRET_KEY/);
  assert.match(runner, /PGHOSTADDR/);
  assert.match(runner, /PGHOST.*\/\*/);
  assert.match(runner, /createdb "\$test_db"/);
  assert.match(runner, /dropdb --if-exists "\$test_db"/);
  assert.match(runner, /--file="\$migration"/);
  assert.match(runner, /--file="\$integration_sql"/);
  assert.match(sql, /rule_sources/);
  assert.match(sql, /effective_date/);
  assert.match(sql, /applicable_condition/);
  assert.match(sql, /fine_min/);
  assert.match(sql, /fine_max/);
  assert.match(sql, /p_change_reason/);
  assert.match(sql, /ROLLBACK;/);
  assert.match(sql, /verified rule downgrade is blocked without explicit authorization/);
});
