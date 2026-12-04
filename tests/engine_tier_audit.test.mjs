import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createNarrationWorkBudget } from '../public/assets/js/pocket_backend_policy.js';

test('the service worker and runtime ship only the Pocket narration worker', async () => {
  for (const file of ['public/sw.js', 'public/assets/js/audio_core.js']) {
    const source = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    assert.match(source, /pocket_worker\.js\?v=/);
    assert.doesNotMatch(source, /kokoro_worker|\/models\/kokoro/);
  }
});

test('sustained rendering spends a shared budget before resting', () => {
  let now = 0;
  const budget = createNarrationWorkBudget({ now: () => now, workMs: 30, restMs: 15 });
  const endFirst = budget.start();
  now = 10;
  const endSecond = budget.start();
  now = 20;
  endFirst();
  now = 30;
  assert.ok(budget.delay() > 0);
  endSecond();
  assert.equal(budget.delay(), 15);
  now = 37;
  assert.equal(budget.delay(), 8);
  now = 45;
  assert.equal(budget.delay(), 0);
  const endAfterRest = budget.start();
  now = 55;
  endAfterRest();
  assert.equal(budget.delay(), 0);
});
