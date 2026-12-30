const VALID_STATUSES = new Set(['verified', 'pending', 'unverified', 'expired']);
const MODEL_RULE_CODES = new Set(['red-light', 'parking', 'lane-line', 'double-parking', 'unknown']);
const VEHICLE_TYPES = new Set(['car', 'motorcycle', 'truck', 'bus']);
const RULE_SCENARIOS = {
  'red-light': new Set(['red-light-general', 'red-light-turn']),
  parking: new Set(['no-parking-sign', 'no-parking-line', 'handicap-space', 'parking-time-location-method', 'parking-bus-stop']),
  'lane-line': new Set(['lane-marking', 'no-turn', 'direction-marking', 'traffic-signal-violation', 'traffic-controller']),
  'double-parking': new Set(['temporary-stop-direction', 'temporary-stop-prohibited', 'double-parking', 'bus-stop-clearance', 'intersection-clearance']),
};
const INSUFFICIENT_MESSAGE = '目前無法可靠確認適用法規及罰款區間。';

function jsonResponse(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

function requiredConfig() {
  const url = String(process.env.SUPABASE_URL || '').trim();
  const key = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) throw new Error('RULES_DATABASE_NOT_CONFIGURED');
  return { url: url.replace(/\/$/, ''), key };
}

async function supabaseRequest(path) {
  const { url, key } = requiredConfig();
  const headers = {
    apikey: key,
    Accept: 'application/json',
  };
  if (key.startsWith('eyJ')) {
    headers.Authorization = `Bearer ${key}`;
  }
  const response = await fetch(`${url}/rest/v1/${path}`, {
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`RULES_DATABASE_REQUEST_FAILED_${response.status}`);
  return response.json();
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function verifiedByToday(value, today) {
  const date = typeof value === 'string' ? value.slice(0, 10) : '';
  const timestamp = typeof value === 'string' ? Date.parse(value) : NaN;
  return validDate(date) && date <= today &&
    Number.isFinite(timestamp) && timestamp <= Date.now();
}

function officialUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.endsWith('.gov.tw');
  } catch {
    return false;
  }
}

function ruleIsVerifiable(rule, today) {
  const source = rule.source;
  return rule.verification_status === 'verified' &&
    Boolean(rule.law_name) &&
    Boolean(rule.article_number) &&
    officialUrl(rule.official_source_url) &&
    Boolean(rule.source_authority) &&
    source?.verification_status === 'verified' &&
    source?.source_url === rule.official_source_url &&
    verifiedByToday(source?.last_checked_at, today) &&
    validDate(rule.effective_date) &&
    rule.effective_date <= today &&
    (!rule.expiration_date || rule.expiration_date >= today) &&
    verifiedByToday(rule.last_verified_at, today);
}

function penaltyIsVerifiable(penalty, today) {
  return penalty.verification_status === 'verified' &&
    officialUrl(penalty.official_source_url) &&
    validDate(penalty.effective_date) &&
    penalty.effective_date <= today &&
    (!penalty.expiration_date || penalty.expiration_date >= today) &&
    verifiedByToday(penalty.last_verified_at, today) &&
    Number.isInteger(Number(penalty.fine_min)) &&
    Number.isInteger(Number(penalty.fine_max)) &&
    penalty.fine_min != null &&
    penalty.fine_max != null &&
    Number(penalty.fine_min) >= 0 &&
    Number(penalty.fine_max) >= Number(penalty.fine_min);
}

function statusFor(rule, today) {
  if (rule.verification_status === 'expired' ||
      (validDate(rule.expiration_date) && rule.expiration_date < today)) return 'expired';
  if (!VALID_STATUSES.has(rule.verification_status)) return 'unverified';
  if (rule.verification_status === 'verified' &&
      validDate(rule.effective_date) && rule.effective_date > today) return 'pending';
  if (rule.verification_status === 'verified' && !ruleIsVerifiable(rule, today)) return 'unverified';
  return rule.verification_status;
}

function insufficient(status = 'insufficient_official_data', missing = []) {
  return {
    status,
    rule: null,
    fineMin: null,
    fineMax: null,
    message: INSUFFICIENT_MESSAGE,
    missing,
  };
}

export async function lookupRule(violationType, vehicleType = '', scenario = '') {
  if (typeof violationType !== 'string' || !MODEL_RULE_CODES.has(violationType) || violationType === 'unknown') {
    return insufficient('insufficient_official_data', ['可對應的違規類型']);
  }

  const supportedScenario = RULE_SCENARIOS[violationType]?.has(scenario);
  const lookupKeys = supportedScenario && scenario !== violationType
    ? [scenario, violationType]
    : [violationType];
  let rule = null;
  for (const key of lookupKeys) {
    const rows = await supabaseRequest(
      `traffic_rules?select=*,source:rule_sources(*),penalty_ranges(*)&violation_type=eq.${encodeURIComponent(key)}&limit=1`,
    );
    if (rows?.[0]) {
      rule = rows[0];
      break;
    }
  }
  if (!rule) return insufficient('insufficient_official_data', ['此違規類型的官方法規資料']);

  const today = new Date().toISOString().slice(0, 10);
  const verificationStatus = statusFor(rule, today);
  const missing = [];
  if (!rule.law_name) missing.push('法規名稱');
  if (!rule.article_number) missing.push('適用條文');
  if (!officialUrl(rule.official_source_url) ||
      rule.source?.verification_status !== 'verified' ||
      rule.source?.source_url !== rule.official_source_url ||
      !verifiedByToday(rule.source?.last_checked_at, today)) missing.push('已查證的官方條文來源');
  if (!rule.source_authority) missing.push('主管機關');
  if (!validDate(rule.effective_date)) missing.push('生效日期');
  if (!verifiedByToday(rule.last_verified_at, today)) missing.push('最後查證日期');
  if (verificationStatus !== 'verified') {
    const status = verificationStatus === 'expired' ? 'expired' : verificationStatus;
    return {
      ...insufficient(status, missing.length ? missing : ['法規查證狀態']),
      rule: {
        violationType: rule.violation_type,
        name: rule.violation_name,
        verificationStatus,
      },
    };
  }

  const ruleResult = {
    id: rule.id,
    violationType: rule.violation_type,
    name: rule.violation_name,
    description: rule.description || '',
    lawName: rule.law_name,
    articleNumber: rule.article_number,
    paragraph: rule.paragraph,
    item: rule.item,
    officialSourceUrl: rule.official_source_url,
    sourceAuthority: rule.source_authority,
    sourceName: rule.source?.source_name,
    effectiveDate: rule.effective_date,
    expirationDate: rule.expiration_date,
    lastVerifiedAt: rule.last_verified_at,
    verificationStatus,
  };
  const ranges = Array.isArray(rule.penalty_ranges) ? rule.penalty_ranges : [];
  const supportedVehicle = VEHICLE_TYPES.has(vehicleType);
  const exactRanges = supportedVehicle && supportedScenario
    ? ranges.filter((range) =>
      range.vehicle_type === vehicleType && range.applicable_condition === scenario)
    : [];
  const allVehicleRanges = supportedVehicle && supportedScenario
    ? ranges.filter((range) =>
      range.vehicle_type === 'all' && range.applicable_condition === scenario)
    : [];
  const scopedRanges = exactRanges.length ? exactRanges : allVehicleRanges;
  const undatedRange = scopedRanges.find((range) =>
    !validDate(range.effective_date) &&
    range.verification_status !== 'expired' &&
    (!validDate(range.expiration_date) || range.expiration_date >= today),
  );
  const effectiveRanges = scopedRanges
    .filter((range) => validDate(range.effective_date) && range.effective_date <= today)
    .sort((left, right) => right.effective_date.localeCompare(left.effective_date));
  const matchingRange = undatedRange || effectiveRanges[0] || null;
  const validRange = matchingRange && penaltyIsVerifiable(matchingRange, today);

  if (!validRange) {
    const expiredRange = Boolean(matchingRange) && (
      matchingRange.verification_status === 'expired' ||
      (validDate(matchingRange.expiration_date) && matchingRange.expiration_date < today)
    );
    const pendingRange = matchingRange
      ? matchingRange.verification_status === 'pending' ||
        (validDate(matchingRange.effective_date) && matchingRange.effective_date > today)
      : scopedRanges.some((range) =>
        (validDate(range.effective_date) && range.effective_date > today) ||
        range.verification_status === 'pending',
      );
    const unverifiedRange = Boolean(matchingRange) &&
      matchingRange.verification_status !== 'expired' &&
      matchingRange.verification_status !== 'pending';
    const matchingUnverified = Boolean(matchingRange) || pendingRange;
    return {
      ...insufficient(expiredRange ? 'expired' : pendingRange ? 'pending' : unverifiedRange ? 'unverified' : 'insufficient_official_data', [
        supportedVehicle ? '' : '適用車種',
        supportedScenario ? '' : '適用情境',
        matchingUnverified ? '罰款區間的官方來源、生效日期或查證狀態' : '符合車種及情境的官方罰款區間',
      ].filter(Boolean)),
      rule: ruleResult,
    };
  }

  return {
    status: 'verified',
    rule: ruleResult,
    fineMin: Number(matchingRange.fine_min),
    fineMax: Number(matchingRange.fine_max),
    applicableVehicleType: matchingRange.vehicle_type,
    applicableCondition: matchingRange.applicable_condition,
    penaltySourceUrl: matchingRange.official_source_url,
    penaltyEffectiveDate: matchingRange.effective_date,
    penaltyExpirationDate: matchingRange.expiration_date,
    penaltyLastVerifiedAt: matchingRange.last_verified_at,
    message: '',
    missing: [],
  };
}

export function resolveRuleCode(code) {
  return typeof code === 'string' && MODEL_RULE_CODES.has(code) ? code : null;
}

export function calculateTotal(items) {
  const verified = items.filter((item) =>
    item.status === 'verified' &&
    Number.isFinite(item.fineMin) &&
    Number.isFinite(item.fineMax),
  );
  return verified.length
    ? {
        min: verified.reduce((sum, item) => sum + item.fineMin, 0),
        max: verified.reduce((sum, item) => sum + item.fineMax, 0),
      }
    : { min: null, max: null };
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return jsonResponse(res, 405, { error: 'Method not allowed' });
  const violationType = req.query?.violationType;
  if (!violationType) return jsonResponse(res, 400, { error: 'violationType is required' });
  try {
    const result = await lookupRule(
      String(violationType),
      String(req.query?.vehicleType || ''),
      String(req.query?.scenario || ''),
    );
    return jsonResponse(res, 200, result);
  } catch (error) {
    const missingConfig = error.message === 'RULES_DATABASE_NOT_CONFIGURED';
    return jsonResponse(res, missingConfig ? 503 : 502, {
      status: 'database_unavailable',
      error: missingConfig ? '法規資料庫尚未設定。' : '法規資料庫暫時無法連線。',
    });
  }
}
