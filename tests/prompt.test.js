import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVisionPrompt, PROMPT_VERSION } from '../api/prompt.js';

test('vision prompt loads and uses fixed violation codes', () => {
  const prompt = buildVisionPrompt();
  assert.equal(typeof prompt, 'string');
  assert.ok(prompt.length > 100);
  assert.match(prompt, /red-light/);
  assert.match(prompt, /double-parking/);
  assert.match(prompt, /unknown/);
  assert.match(prompt, /不要回傳或猜測罰款數字/);
  assert.equal(PROMPT_VERSION, '1.3-fixed-codes');
});
