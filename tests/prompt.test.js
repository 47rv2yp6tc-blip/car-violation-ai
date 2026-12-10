import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVisionPrompt, PROMPT_VERSION } from '../api/prompt.js';

test('vision prompt includes legal context and fixed codes', () => {
  const prompt = buildVisionPrompt();
  assert.match(PROMPT_VERSION, /law-context/);
  assert.match(prompt, /道路交通管理處罰條例第53條/);
  assert.match(prompt, /law\.moj\.gov\.tw/);
  assert.match(prompt, /red-light/);
  assert.match(prompt, /不得回傳或猜測罰款數字/);
  assert.match(prompt, /unknown/);
});
