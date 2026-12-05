// v2 voice-reliability fixes. Each test names the field symptom it prevents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

function slice(source, start, end) {
  const a = source.indexOf(start);
  assert.ok(a >= 0, `${start} must be locatable`);
  const b = source.indexOf(end, a + start.length);
  return source.slice(a, b < 0 ? undefined : b);
}

// ── A yield is not a failure ────────────────────────────────────────────────
// Symptom: a paragraph cached in the background was silently skipped whenever
// live playback preempted its render, so playback later stalled on it. The
// worker's yield was caught in _generatePocketAttempt and turned into a fatal
// quality result; buffer_manager matched that as a quality failure, set
// failCount = 3 and skipped the paragraph, and the drift guard logged a
// failure that never happened.

test('a preempted cache render reaches the cache loop as a yield', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /const NARRATION_YIELD_MESSAGE = 'Narration cache yielded to playback';/);

  const attempt = slice(audio, 'async function _generatePocketAttempt(', '\n}\n');
  const attemptCatch = attempt.slice(attempt.lastIndexOf('} catch (err) {'));
  assert.ok(
    attemptCatch.indexOf('if (signal?.aborted || _isNarrationYield(err)) throw err;') >= 0
      && attemptCatch.indexOf('if (signal?.aborted || _isNarrationYield(err)) throw err;') < attemptCatch.indexOf('fatal: true'),
    'the attempt must rethrow a yield before building a fatal quality result',
  );

  const generate = slice(audio, 'window.generateChunk = async function(text, voice, ctx = null) {', 'window.generateChunkStream');
  const outerCatch = generate.slice(generate.lastIndexOf('} catch (e) {'));
  assert.ok(
    outerCatch.indexOf('if (_isNarrationYield(e)) throw e;') >= 0
      && outerCatch.indexOf('if (_isNarrationYield(e)) throw e;') < outerCatch.indexOf('_resetPocketEngineForBackend'),
    'generateChunk must pass a yield through before it resets the engine or returns null',
  );
});

test('the cache loop requeues a yield on its own budget', async () => {
  const buffer = await read('public/assets/js/buffer_manager.js');
  assert.match(buffer, /const yielded = err\?\.message === 'Narration cache yielded to playback';/);
  assert.match(buffer, /const counter = yielded \? 'yieldRetries' : 'resetRetries';/);
  assert.match(buffer, /const limit = yielded \? 40 : 6;/);
  for (const worker of ['pocket_worker.js']) {
    const source = await read(`public/assets/js/${worker}`);
    assert.match(source, /= 'Narration cache yielded to playback';/, `${worker} posts the same message`);
  }
});

// ── Drift guard: artifacts only, one tier per chapter ───────────────────────
// Symptom: emotion switched on and off between consecutive paragraphs. The
// guard counted timeouts, yields and soft warnings as failures and applied a
// demotion immediately, mid-chapter.

test('the prosody tier is frozen per chapter and moved only by real artifacts', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const tier = slice(audio, 'function _effectiveProsodyTier() {', '\n}\n');
  assert.match(tier, /_frozenProsodyTier/);
  assert.match(audio, /function _isProsodyArtifact\(attempt\) \{\s*\n\s*return attempt\?\.quality\?\.fatal === true && Number\(attempt\?\.result\?\.audio\?\.length \|\| 0\) > 0;/);
  const sync = slice(audio, 'function _syncProsodyDriftToPosition() {', '\n}\n');
  assert.match(sync, /_frozenProsodyTier = null;/, 'a chapter boundary re-freezes the tier');
  assert.doesNotMatch(sync, /if \(moved\) _prosodyDrift\.reset\(\);/, 'a chapter boundary must not discard the demotion it should apply');
});

// ── Cache tag says how the audio was rendered ───────────────────────────────
// Symptom: grain and timbre changed paragraph to paragraph in cached chapters.
// FP16- and INT8-vocoded (and block-4 vs per-frame) paragraphs shared one key.

test('the cache tag records vocoder precision, decode path and applied tier', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const tag = slice(audio, 'function _prosodyCacheTag(', 'window._prosodyCacheTag');
  assert.match(tag, /`mm\$\{runtime\.mimiPrecision \|\| 'int8'\}`/);
  assert.match(tag, /`dp\$\{runtime\.decodePath \|\| 'frame'\}`/);
  assert.match(tag, /`et\$\{prosodyTier \?\? _effectiveProsodyTier\(\)\}`/);
  const worker = await read('public/assets/js/pocket_worker.js');
  assert.match(worker, /decodePath: \(flowLmUnifiedSession \|\| flowLmWasmBlockSession \|\| flowLmDecodeBlockSession\) \? 'block4' : 'frame',/);
  assert.match(worker, /loadedMimiFilename = filename;/);
});

// ── Recycles stay off the live path ─────────────────────────────────────────
// Symptom: a multi-second pause every ~20 paragraphs, mid-chapter. The worker
// recycle was checked at the top of every generateChunk, the live one included.

test('the worker recycle defers past live playback until a hard ceiling', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const recycle = slice(audio, 'async function _maybeRecyclePocketEngine() {', '\n}\n');
  assert.match(recycle, /if \(window\._playPriority === true && window\._pocketParagraphCount < recycleEvery \* 2\) return false;/);
  assert.ok(
    recycle.indexOf('window._playPriority === true') < recycle.indexOf('_resetPocketEngineForBackend'),
    'the live-path check must come before the teardown',
  );
});

// ── A reload failure does not swap the narrator mid-chapter ─────────────────
// Symptom: the voice changed to Kokoro partway through a chapter after one
// failed recycle reload.

test('reloading an engine that already ran retries before stepping down', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /const POCKET_RELOAD_BACKOFF_MS = Object\.freeze\(\[2000, 6000\]\);/);
  const wrapper = slice(audio, 'async function _loadPocketEngine() {', '\nasync function _loadPocketEngineOnce(');
  assert.match(wrapper, /const isReload = _enginesLoadedThisPage\.has\(engine\);/);
  assert.match(wrapper, /_loadPocketEngineOnce\(\{ suppressDegrade: isReload \}\)/,
    'a first load still steps down immediately; a reload does not');
  assert.match(wrapper, /_loadPocketEngineOnce\(\{ suppressDegrade: !last \}\)/,
    'the final retry is allowed to step down, so the reader is never left in silence');
  const once = slice(audio, 'async function _loadPocketEngineOnce(options = {}) {', '\n}\n\n// A failed engine');
  assert.match(once, /if \(!options\.suppressDegrade\) _fallbackToWebSpeech\(\);/);
});

// ── One engine load at a time ───────────────────────────────────────────────
// Symptom (iPhone 16, 2026-11-30): skipping ahead dropped narration to the
// device voice. A reset was settling when both the cache loop and playback
// asked for the engine; each waited on the reset, woke, saw 'idle' and awaited
// once more before marking the load, so each built a worker. Reproduced
// headlessly: two workers posted 'init' in the same millisecond.

test('nothing awaits between finding the engine idle and marking it loading', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const once = slice(audio, 'async function _loadPocketEngineOnce(options = {}) {', '\n}\n\n// A failed engine');
  const marked = once.indexOf("_setNeuralState('loading');");
  assert.ok(marked > 0, 'the load must still mark itself');
  const before = once.slice(0, marked);
  const idleCheck = before.lastIndexOf("if (neuralState === 'loading') {");
  assert.ok(idleCheck > 0, 'a caller that finds a load in flight must wait on it');
  // Only the wait on that in-flight load may sit after the reset wait, and it returns.
  const code = before.replace(/^\s*\/\/.*$/gm, '');
  const awaits = [...code.matchAll(/\bawait\s+([A-Za-z_.]+)/g)].map((m) => m[1]);
  assert.deepEqual(awaits, ['_pocketResetPromise', '_engineReadyPromise'],
    'any other await here lets a second caller start a second engine');
  assert.ok(before.indexOf('await _pocketResetPromise') < before.indexOf('const engine = _resolveActiveEngine();'),
    'the reset wait comes first, so everything after it runs in one step');
  assert.match(once.slice(idleCheck, marked), /await _engineReadyPromise;\s*\n\s*return neuralState === 'ready';/);
  assert.ok(once.indexOf('await _clearCorruptedCacheOnce();') > marked, 'the cache wipe runs inside the load');

  const wrapper = slice(audio, 'async function _loadPocketEngine() {', '\nasync function _loadPocketEngineOnce(');
  const failed = wrapper.indexOf("if (!isReload || neuralState !== 'failed') return first;");
  const retry = wrapper.indexOf('_pocketReloadRetryPromise = (async () => {');
  assert.match(wrapper.slice(failed, retry), /if \(_pocketReloadRetryPromise\) return _pocketReloadRetryPromise;/,
    'callers that waited on the same failed load must share one retry');
});

// ── Gentle emotion actually reaches the render ──────────────────────────────
// Symptom (found by tools/longform_bench.mjs): expressive narration was flat.
// Every shipped voice lists only a neutral reference FILE, and the delivery
// emotion was clipped to that list, so every paragraph rendered at the neutral
// temperature. Delivery and file are now separate questions.

test('delivery emotion is not clipped to the voice files that exist', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const resolve = slice(audio, 'function _resolveEmotionForVoice(', '\n}\n');
  assert.doesNotMatch(resolve, /availableEmotions/, 'reference files must not decide the delivery emotion');
  assert.match(resolve, /const available = mode === 'expressive' \? POCKET_ALL_EMOTIONS : POCKET_SAFE_EMOTIONS;/);
  // The file still falls back to neutral, so the timbre stays one narrator...
  const utils = await read('public/assets/js/engine_utils.js');
  assert.match(utils, /if \(voice && voice\.availableEmotions\.includes\(emotion\)\) return `\$\{base\}_\$\{emotion\}`;\s*\n\s*return `\$\{base\}_\$\{window\.POCKET_DEFAULT_EMOTION\}`;/);
  // ...and the onset fade keys on the FILE, so a delivery-only change adds none.
  assert.match(audio, /const switched = _lastSynthesizedVoiceAsset !== null && voiceAsset !== _lastSynthesizedVoiceAsset;/);
  // Gentle: the balanced caps stay inside a narrow band around neutral.
  const caps = slice(audio, 'const POCKET_BALANCED_TEMP_CAPS = {', '};');
  const values = [...caps.matchAll(/: (0\.\d+)/g)].map((m) => Number(m[1]));
  assert.ok(values.length >= 8 && Math.max(...values) - Math.min(...values) <= 0.06, `balanced caps ${values}`);
});

// ── The playback runway follows measured speed ──────────────────────────────
// Symptom: "slow to start". With a cache job running, Play waited for a flat
// 20 paragraphs even on a phone rendering at twice real time.

test('the runway is 20 when slow or unknown and shrinks to 2 when fast', async () => {
  const buffer = await read('public/assets/js/buffer_manager.js');
  const fnSource = slice(buffer, 'export function playbackRunwayForRtf(rtf) {', '\n}\n');
  const runway = new Function('PLAYBACK_RUNWAY_MAX', 'PLAYBACK_RUNWAY_MIN',
    `${fnSource.replace('export ', '')}\n}\nreturn playbackRunwayForRtf;`)(20, 2);
  assert.equal(runway(null), 20, 'no measurement keeps the safe runway');
  assert.equal(runway(1.4), 20, 'slower than real time keeps the safe runway');
  assert.equal(runway(0.95), 20);
  assert.equal(runway(0.49), 2, 'the benchmarked desktop speed starts almost at once');
  assert.equal(runway(0.5), 2);
  const mid = runway(0.72);
  assert.ok(mid > 2 && mid < 20, `0.72 interpolates (got ${mid})`);
  assert.match(buffer, /recordNarrationRtf\(diag\.realTimeFactor\);/);
  assert.match(buffer, /const RTF_MIN_SAMPLES = 3;/, 'one fast paragraph must not unlock playback');
  assert.match(buffer, /stored\.context === _rtfContextKey\(\)/, 'a stored speed only applies to the same engine and threads');
});

// ── A frame-budget cut is a bad render ──────────────────────────────────────
// Symptom: clipped sentence endings. The worker counted chunks it stopped at
// the frame budget before end-of-speech, but only as telemetry.

test('a chunk cut at the frame budget is a fatal verdict, so it is re-rolled', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const inspect = slice(audio, 'function _inspectPocketAudioQuality(', '\n}\n');
  assert.match(inspect, /if \(Number\(result\?\.telemetry\?\.frameBudgetStops\) > 0\) \{\s*\n\s*fatal = true;\s*\n\s*reasons\.push\('frame budget cut'\);/);
  const worker = await read('public/assets/js/pocket_worker.js');
  assert.match(worker, /if \(!control\.frameLimit && reachedFrameBudget && !eosTailComplete\) frameBudgetStops/);
});

test('a neutral fallback file does not lock emotion when the position is known', async () => {
  // The first fix above was not enough: every caller handed generateChunk the
  // file id (alba_neutral), whose emotion suffix re-locked the paragraph to
  // neutral inside _resolvePocketRoute. Measured, not assumed: the benchmark
  // still rendered 43/43 paragraphs at 0.30 until this landed.
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /const lockedEmotion = \(ctx && assetEmotion === 'neutral'\) \? null : assetEmotion;/);
  assert.match(audio, /window\.generateChunk = async function\(text, voice, ctx = null\) \{/);
  assert.match(audio, /window\.generateChunkStream = async function\(text, voice, onSegment, ctx = null\) \{/);
  const routes = audio.match(/const route = _resolvePocketRoute\(engine, voice, text, ctx\);/g) || [];
  assert.equal(routes.length, 2, 'both generators route with the position');
  // Every caller passes the position it already built for the plan lookup.
  assert.match(audio, /const render = \{ chapIdx: c, paraIdx: p, renderSource: 'lookahead' \};/);
  assert.match(audio, /window\.generateChunk\(text, cleanVoice, \{ storyTitle: title, \.\.\.render \}\)/);
  assert.match(audio, /await window\.generateChunk\(text, cleanVoice, request\);/);
  assert.match(audio, /const render = \{ chapIdx, paraIdx, renderSource: 'playback' \};/);
  assert.match(audio, /const request = \{ storyTitle: title, \.\.\.render, signal,/);
  const buffer = await read('public/assets/js/buffer_manager.js');
  assert.match(buffer, /await window\.generateChunk\(task\.text, routedVoice, \{\s*storyTitle: task\.storyTitle, chapIdx: task\.chapIdx, paraIdx: task\.paraIdx,/);
});

test('the pitch baseline is kept per voice and delivery emotion', async () => {
  // All emotions render through one neutral file; a baseline keyed on the file
  // pooled them and flagged ordinary emotional pitch as drift.
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /\? `\$\{route\.baseVoice\}_\$\{route\.emotion \|\| 'neutral'\}`/);
  assert.match(audio, /const quality = _inspectPocketAudioQuality\(result, text, pitchKey\);/);
});
