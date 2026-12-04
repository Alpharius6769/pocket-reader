import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  NARRATION_ENGINE_TIERS,
  isNeuralEngine,
  migrateNarrationEngine,
  selectNarrationEngine,
} from '../public/assets/js/pocket_backend_policy.js';

test('retired engine choices resolve to Device Voice', () => {
  assert.deepEqual(NARRATION_ENGINE_TIERS, ['webspeech', 'pocket']);
  for (const engine of ['kokoro', 'kitten', 'webspeech']) {
    assert.equal(migrateNarrationEngine(engine), 'webspeech');
    const storage = { getItem: () => engine };
    assert.equal(selectNarrationEngine({ storage }).engine, 'webspeech');
  }
  assert.equal(isNeuralEngine('webspeech'), false);
  assert.equal(isNeuralEngine('pocket'), true);
  assert.equal(migrateNarrationEngine('unknown'), null);
});

test('Pocket startup failure uses Device Voice for the session without changing preferences', async () => {
  const audio = await readFile(new URL('../public/assets/js/audio_core.js', import.meta.url), 'utf8');
  const fallback = audio.slice(audio.indexOf('function _fallbackToWebSpeech()'), audio.indexOf('// ── Play button'));
  assert.match(audio, /if \(!options\.suppressDegrade\) _fallbackToWebSpeech\(\)/);
  assert.match(fallback, /_pocketNeuralEngineUnavailable = true/);
  assert.match(fallback, /ui\.engineControlsChanged\(\)/);
  assert.doesNotMatch(fallback, /saveLocalData|writeNarrationEngineOverride|pausePlayback\(\)/);
});

test('at most 4 GB of reported RAM defaults to Device Voice on every platform', () => {
  for (const platform of ['ios', 'android', 'desktop']) {
    for (const deviceMemory of [0.5, 2, 4]) {
      const base = { capability: { platform }, deviceMemory, storage: null };
      const result = selectNarrationEngine(base);
      assert.equal(result.engine, 'webspeech');
      assert.equal(result.automatic, true);
      assert.equal(selectNarrationEngine({ ...base, override: 'pocket' }).engine, 'pocket');
    }
    for (const deviceMemory of [0, undefined, 8]) {
      assert.equal(selectNarrationEngine({ capability: { platform }, deviceMemory, storage: null }).engine, 'pocket');
    }
  }
});
