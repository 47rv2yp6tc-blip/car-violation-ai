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
  assert.match(prompt, /不要回傳或猜測/);
  assert.match(prompt, /vehicle_type/);
  assert.equal(PROMPT_VERSION, '1.4-database-rules');
});
