import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('audio_core.js plays silent audio keep-alive during active narration', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  // startBgKeepAlive must invoke audio.play() on the silent loop element
  assert.match(audio, /function _ensureBgKeepAlive\(\)/);
  assert.match(audio, /export function startBgKeepAlive\(\)/);
  assert.match(audio, /const audio = _ensureBgKeepAlive\(\);/);
  assert.match(audio, /if \(audio && audio\.paused\) \{\s*audio\.play\(\)\.catch\(\(\) => \{\}\);/);
});

test('stopBgKeepAlive stops the loops once Pocket playback stops', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /function stopBgKeepAlive\(\) \{\s*if \(!window\.isPlaying \|\| !_isNeuralEngine/);
});
test('_preferDirectMobileMediaPlayback returns true for OS background entitlement', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /function _preferDirectMobileMediaPlayback\(\)[\s\S]*?return true;/);
});

test('a locked silent session has a bounded stall watchdog', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /if \(window\.isPlaying\) \{\s*startBgKeepAlive\(\);\s*_preloadNextParagraphAudio\(\);\s*_watchBackgroundPlayback\(\);/);
  assert.match(audio, /lastProgressAt >= BACKGROUND_PLAYBACK_STALL_MS\) \{\s*_stopStalledPlayback\(\)/);
});
test('window._resetPocketEngineForBackend is reachable from buffer_manager.js', async () => {
  // buffer_manager's caching circuit breaker (2+ consecutive errors) recovers by
  // calling window._resetPocketEngineForBackend() — it runs in a different module
  // scope than audio_core.js, so the reset function MUST be attached to window or
  // the `typeof window._resetPocketEngineForBackend === 'function'` guard is
  // always false and the recovery path silently never fires, letting background
  // caching stall on a bad worker instead of resetting it.
  const audio = await read('public/assets/js/audio_core.js');
  const buffer = await read('public/assets/js/buffer_manager.js');
  assert.match(audio, /window\._resetPocketEngineForBackend = _resetPocketEngineForBackend;/);
  assert.match(buffer, /typeof window\._resetPocketEngineForBackend === 'function'/);
});

test('locked synthesis has a shorter cancellation deadline', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /const FOREGROUND_TIMEOUT_MS = 60000;/);
  assert.match(audio, /const BACKGROUND_TIMEOUT_MS = 25000;/);
  assert.match(audio, /const timeoutMs = budgetMs\(\);[\s\S]*?cancel_generation/);
  assert.match(audio, /document\.hidden \? BACKGROUND_TIMEOUT_MS : QUEUED_TIMEOUT_MS/);
});
test('local-file-path intercept in loadStory does not swallow the app\'s own internal reference URLs', async () => {
  // loadStory's "user pasted a local filesystem path" heuristic used a bare
  // leading-"/" regex alternative that ALSO matched this app's own internal
  // reference schemes (/api/library/curated/... for curated stories,
  // /local-upload/... for re-opened uploads) — exactly the fetchUrl values
  // step 1 legitimately produces once a library entry's cached chapters are
  // missing. Live-verified: every not-yet-cached curated story hit a blocking
  // alert() in the foreground and a silent no-op return in background/silent
  // calls (preventNavigate) — i.e. it never loaded, foreground OR background.
  const api = await read('public/assets/js/api_core.js');
  assert.match(api, /const _isAppInternalRef = \/\^\(\\\/api\\\/\|\\\/local-upload\\\/\|local:\\\/\\\/\)\/i\.test\(_trimmedUrl\);/);
  assert.match(api, /if \(!_isAppInternalRef && \(_trimmedUrl\.match/);
});

// The anvil-app mirror assertion that lived here is deleted along with Anvil
// itself (Phase 5). The assertions it duplicated all run above against the
// canonical public/assets/js sources.

test('returning to the same story resumes an interrupted preparation', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /_stopPocketNarrationWork\(\);\s*_interruptedRunway = runway;/);
  assert.match(audio, /_recoverStalledPlayback\('visible'\);\s*_closeLockSession\(\);\s*_resumeForegroundRunway\(\);/);
  assert.match(audio, /pending && !window\.isPlaying && _runwayContext\(\)\?\.key === pending\.key/);
  assert.match(audio, /prepareNarrationRunway\(\{ target: pending\.target \}\)/);
});
