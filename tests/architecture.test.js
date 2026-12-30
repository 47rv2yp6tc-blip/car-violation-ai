import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateTotal, resolveRuleCode } from '../api/rules.js';
import { buildVisionPrompt, PROMPT_VERSION } from '../api/prompt.js';

test('model output is accepted only as a safe canonical lookup key', () => {
  assert.equal(resolveRuleCode('red-light'), 'red-light');
  assert.equal(resolveRuleCode('不明違規'), null);
  assert.equal(resolveRuleCode('../red-light'), null);
});

test('vision prompt contains legal context', () => {
  const prompt = buildVisionPrompt();
  assert.match(PROMPT_VERSION, /database-rules/);
  assert.match(prompt, /請不要回傳或猜測/);
  assert.match(prompt, /vehicle_type/);
});

test('only verified ranges contribute to the reference total', () => {
  assert.deepEqual(calculateTotal([
    { status:'verified', fineMin:600, fineMax:1200 },
    { status:'unverified', fineMin:1000, fineMax:3000 },
    { status:'verified', fineMin:null, fineMax:null },
  ]), { min:600, max:1200 });
});
