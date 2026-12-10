import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateFine, calculateTotal, resolveRuleCode } from '../api/rules.js';
import { normalizeResult } from '../api/analyze.js';

test('canonical and displayed names resolve to an exact supported rule',()=>{
  assert.equal(resolveRuleCode('red-light',''), 'red-light');
  assert.equal(resolveRuleCode('','疑似闖紅燈'), 'red-light');
  assert.equal(resolveRuleCode('','不明違規'), null);
});

test('estimated official rule range is returned and included in estimate totals',()=>{
  const result=normalizeResult({violations:[{violation_code:'red-light',violation:'疑似闖紅燈',confidence:90,evidence:'紅燈時車輛進入路口'}]});
  const violation=result.violations[0];
  assert.equal(violation.rule.id,'red-light');
  assert.equal(violation.fine_status,'calculated');
  assert.equal(violation.fine_min,1800);
  assert.equal(violation.fine_max,5400);
  assert.equal(result.estimated_fine_min,1800);
  assert.equal(result.estimated_fine_max,5400);
  assert.equal(result.fine_calculation_status,'estimate_only');
});

test('uncertain findings are not included in aggregate estimates',()=>{
  const result=normalizeResult({violations:[{violation_code:'parking',confidence:30,uncertain:true}]});
  assert.equal(result.estimated_fine_min,null);
});

test('unknown codes never get a guessed fine',()=>{
  const result=normalizeResult({violations:[{violation_code:'unknown',violation:'未知類型',confidence:90}]});
  assert.equal(result.violations[0].rule,null);
  assert.equal(result.violations[0].fine_min,null);
  assert.equal(calculateFine('unknown').status,'rule_not_found');
  assert.deepEqual(calculateTotal([{fineMin:null,fineMax:null}]),{min:null,max:null});
});
