import test from 'node:test';
import assert from 'node:assert/strict';
import { attachOfficialRules, normalizeResult } from '../api/analyze.js';

test('model findings remain suspected observations without an official rule lookup', () => {
  const result=normalizeResult({violations:[{
    violation_code:'red-light', violation:'疑似闖紅燈', confidence:90,
    evidence:'紅燈時車輛進入路口', vehicle_type:'car', subcode:'red-light-general',
  }]});
  assert.equal(result.violations[0].violation,'疑似闖紅燈');
  assert.equal(result.violations[0].fine_min,null);
  assert.equal(result.violations[0].fine_max,null);
  assert.equal(result.estimated_fine_min,null);
});

test('unknown codes never receive a database lookup or guessed fine', async () => {
  const result=await attachOfficialRules(normalizeResult({violations:[{
    violation_code:'unknown', violation:'未知類型', confidence:90,
  }]}));
  assert.equal(result.violations[0].rule,null);
  assert.equal(result.violations[0].fine_min,null);
  assert.equal(result.violations[0].rule_lookup_status,'unsupported_violation_type');
});
