import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateFine, calculateTotal } from '../api/rules.js';
import { buildVisionPrompt, PROMPT_VERSION } from '../api/prompt.js';

test('fixed Taiwan rule codes never come from model text', () => {
  assert.equal(calculateFine('red-light').status, 'estimated_range');
  assert.equal(calculateFine('疑似闖紅燈').status, 'rule_not_found');
  assert.equal(calculateFine('unknown').status, 'rule_not_found');
});

test('rules include source, law text and vehicle scope', () => {
  const red = calculateFine('red-light');
  assert.equal(red.fineMin, 1800);
  assert.equal(red.fineMax, 5400);
  assert.match(red.rule.lawText, /闖紅燈/);
  assert.match(red.rule.source, /^https:\/\/law\.moj\.gov\.tw\//);
  assert.ok(Array.isArray(red.rule.subcodes));
  assert.ok(Array.isArray(red.rule.localRules));
  assert.ok(red.rule.vehicleScope);
  assert.match(red.rule.penaltyStandardUrl, /D0080029/);
});

test('vision prompt contains legal context', () => {
  const prompt = buildVisionPrompt();
  assert.match(PROMPT_VERSION, /law-context/);
  assert.match(prompt, /道路交通管理處罰條例第53條/);
  assert.match(prompt, /不得回傳或猜測罰款數字/);
});

test('estimate totals sum finite ranges', () => {
  assert.deepEqual(calculateTotal([{fineMin:600,fineMax:1200},{fineMin:null,fineMax:null}]), {min:600,max:1200});
});
