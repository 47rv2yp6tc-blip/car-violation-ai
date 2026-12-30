import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const inputPath = process.argv[2];
const invokedDirectly = process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  if (!inputPath) {
    console.error('Usage: npm run import:rules -- <verified-rule.json>');
    process.exitCode = 1;
  } else {
    await main(inputPath);
  }
}

async function main(path) {
  try {
    const {
      rule,
      penalties,
      source,
      changeReason,
      snapshot_mode: snapshotMode,
      confirm_full_snapshot: confirmFullSnapshot,
      allow_verified_downgrade: allowVerifiedDowngrade,
    } = JSON.parse(await readFile(path, 'utf8'));
    validateImport({
      rule,
      penalties,
      source,
      changeReason,
      snapshotMode,
      confirmFullSnapshot,
      allowVerifiedDowngrade,
    });
    const baseUrl = process.env.SUPABASE_URL?.replace(/\/$/, '');
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!baseUrl || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the deployment environment.');

    let response;
    try {
      response = await fetch(`${baseUrl}/rest/v1/rpc/import_traffic_rule`, {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          p_rule: rule,
          p_penalties: penalties,
          p_source: source || {},
          p_change_reason: changeReason,
          p_snapshot_mode: snapshotMode,
          p_confirm_full_snapshot: confirmFullSnapshot === true,
          p_allow_verified_downgrade: allowVerifiedDowngrade === true,
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error('Database request failed.');
    }
    if (!response.ok) {
      throw new Error(`Database import failed (${response.status}).`);
    }
    const result = await response.json();
    console.log(`Imported rule ${result.violation_type} (${result.rule_id}).`);
  } catch (error) {
    console.error(`Rule import failed: ${error.message}`);
    process.exitCode = 1;
  }
}

function validateImport({
  rule,
  penalties,
  source,
  changeReason,
  snapshotMode,
  confirmFullSnapshot = false,
  allowVerifiedDowngrade = false,
}) {
  const statuses = new Set(['verified', 'pending', 'unverified', 'expired']);
  const vehicleTypes = new Set(['car', 'motorcycle', 'truck', 'bus']);
  const scenarios = {
    'red-light': new Set(['red-light-general', 'red-light-turn']),
    parking: new Set(['no-parking-sign', 'no-parking-line', 'handicap-space', 'parking-time-location-method', 'parking-bus-stop']),
    'lane-line': new Set(['lane-marking', 'no-turn', 'direction-marking', 'traffic-signal-violation', 'traffic-controller']),
    'double-parking': new Set(['temporary-stop-direction', 'temporary-stop-prohibited', 'double-parking', 'bus-stop-clearance', 'intersection-clearance']),
  };
  const canonicalRuleTypes = new Set(Object.keys(scenarios));
  const officialUrl = (value) => {
    if (!value) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password &&
        !url.port && url.hostname.endsWith('.gov.tw');
    } catch {
      return false;
    }
  };
  const date = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const timestamp = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
  };
  const checkedAt = (value) => typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now();

  if (!rule || typeof rule !== 'object' || !canonicalRuleTypes.has(rule.violation_type) ||
      typeof rule.violation_name !== 'string' || !rule.violation_name.trim()) {
    throw new Error('rule.violation_type and rule.violation_name are required.');
  }
  if (!Array.isArray(penalties) || !statuses.has(rule.verification_status || 'unverified')) {
    throw new Error('penalties must be an array and rule.verification_status must be supported.');
  }
  if (!['full', 'partial'].includes(snapshotMode)) {
    throw new Error("snapshot_mode must be explicitly set to 'full' or 'partial'.");
  }
  if (typeof confirmFullSnapshot !== 'boolean') {
    throw new Error('confirm_full_snapshot must be a boolean.');
  }
  if (typeof allowVerifiedDowngrade !== 'boolean') {
    throw new Error('allow_verified_downgrade must be a boolean.');
  }
  if (allowVerifiedDowngrade && rule.verification_status === 'verified') {
    throw new Error('allow_verified_downgrade may only be used when setting a non-verified status.');
  }
  if (snapshotMode === 'full' && penalties.length === 0 && !confirmFullSnapshot) {
    throw new Error('A full snapshot with an empty penalties array requires confirm_full_snapshot: true.');
  }
  if (snapshotMode === 'partial' && confirmFullSnapshot) {
    throw new Error('confirm_full_snapshot may only be used with snapshot_mode: full.');
  }
  if (rule.effective_date != null && rule.effective_date !== '') {
    if (!date(rule.effective_date)) throw new Error('rule.effective_date must be a valid YYYY-MM-DD date.');
    if (rule.effective_date > new Date().toISOString().slice(0, 10)) {
      throw new Error('目前 schema 為單一現行規則結構，不支援預先匯入未來生效版本。');
    }
  }
  if (rule.official_source_url && !officialUrl(rule.official_source_url)) {
    throw new Error('Rule source must be an HTTPS government domain ending in .gov.tw.');
  }
  if (source?.source_url && !officialUrl(source.source_url)) {
    throw new Error('Source URL must be an HTTPS government domain ending in .gov.tw.');
  }
  if (rule.verification_status === 'verified' &&
      (!rule.law_name || !rule.article_number || !rule.source_authority || !officialUrl(rule.official_source_url) ||
       !date(rule.effective_date) || !checkedAt(rule.last_verified_at) ||
       !source || !officialUrl(source.source_url) || source.source_url !== rule.official_source_url ||
       !checkedAt(source.last_checked_at) ||
       (source.verification_status && source.verification_status !== 'verified'))) {
    throw new Error('Verified rules require law, article, official sources, an effective date, and last verification date.');
  }
  for (const penalty of penalties) {
    if (!penalty || !penalty.vehicle_type || !penalty.applicable_condition ||
        !statuses.has(penalty.verification_status || 'unverified')) {
      throw new Error('Each penalty requires vehicle_type, applicable_condition, and a supported verification_status.');
    }
    if (!vehicleTypes.has(penalty.vehicle_type) ||
        !scenarios[rule.violation_type]?.has(penalty.applicable_condition)) {
      throw new Error('Penalty vehicle_type or applicable_condition is not a supported scope for this rule.');
    }
    if (penalty.official_source_url && !officialUrl(penalty.official_source_url)) {
      throw new Error('Penalty source must be an HTTPS government domain ending in .gov.tw.');
    }
    if (penalty.verification_status === 'verified' &&
        (!Number.isInteger(penalty.fine_min) || !Number.isInteger(penalty.fine_max) ||
         penalty.fine_min < 0 || penalty.fine_max < penalty.fine_min ||
         !officialUrl(penalty.official_source_url) || !date(penalty.effective_date) ||
         !checkedAt(penalty.last_verified_at))) {
      throw new Error('Verified penalty ranges require valid amounts, an official source, effective date, and last verification date.');
    }
  }

  if (typeof changeReason !== 'string' || !changeReason.trim()) {
    throw new Error('changeReason is required for the audit trail.');
  }
}

export { validateImport };
