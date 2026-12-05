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
test('an offline render failure leaves the shared playback worker alone', async () => {
  const buffer = await read('public/assets/js/buffer_manager.js');
  assert.doesNotMatch(buffer, /window\._resetPocketEngineForBackend/);
});

test('locked synthesis has a shorter cancellation deadline', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /const FOREGROUND_TIMEOUT_MS = 60000;/);
  assert.match(audio, /const BACKGROUND_TIMEOUT_MS = 25000;/);
  assert.match(audio, /const timeoutMs = budgetMs\(\);[\s\S]*?cancel_generation/);
  assert.match(audio, /document\.hidden && !cache \? BACKGROUND_TIMEOUT_MS : QUEUED_TIMEOUT_MS/);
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

test('an urgent playback attempt dispatches through the bulk cooldown', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const source = audio.match(/^async function _generatePocketAttempt\([\s\S]*?^\}/m)?.[0];
  assert.ok(source);
  const waitCalls = [];
  const renders = [];
  const worker = { cacheRuntime: {} };
  const dispatch = new Function('waitCalls', 'renders', 'worker', `
    let _pocketWorkEpoch = 0;
    const window = {};
    const _canRunPocketWork = () => true;
    const _narrationWorkBudget = { delay: () => { waitCalls.push(true); return 0; } };
    const ensurePocketVoiceLoaded = async (voice) => voice;
    const _ensurePocketBackendOptimizedForVoice = async () => {};
    const _buildPocketProsodyOpts = (_voice, options) => options;
    const _selectReadyPocketWorker = () => worker;
    const _effectiveProsodyTier = () => 'balanced';
    const _runPocketWorkerGeneration = async (_worker, text, _voice, _opts, handlers) => {
      renders.push({ text, priority: handlers.priority });
      return { audio: [1] };
    };
    const _inspectPocketAudioQuality = () => ({ ok: true });
    const _prosodyCacheTag = () => '#fixture';
    ${source}
    return _generatePocketAttempt;
  `)(waitCalls, renders, worker);

  const route = { engine: 'pocket', voiceId: 'paul_neutral' };
  const urgent = await dispatch(null, 'Listen now', route, 0, { priority: true, urgent: true });
  assert.equal(urgent.quality.ok, true);
  assert.deepEqual(waitCalls, []);
  await dispatch(null, 'Save offline', route, 0, { cache: true });
  assert.equal(waitCalls.length, 1);
  assert.deepEqual(renders, [
    { text: 'Listen now', priority: true },
    { text: 'Save offline', priority: undefined },
  ]);
});

test('superseding a play request cancels the exact worker job and releases its queue slot', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const source = audio.match(/^async function _runPocketWorkerGeneration\([\s\S]*?^\}/m)?.[0];
  assert.ok(source);
  const queue = {};
  const run = new Function('ttsQueue', `
    let ttsMsgId = 20;
    const document = { hidden: true };
    const navigator = { userAgent: 'Android' };
    const isMobileLikePlatform = () => true;
    const _narrationWorkBudget = { start: () => () => {} };
    ${source}
    return _runPocketWorkerGeneration;
  `)(queue);
  const messages = [];
  const worker = { activeTasks: 0, worker: { postMessage: (msg) => messages.push(msg) } };
  const firstRequest = new AbortController();
  const first = run(worker, 'Old position', 'paul', {}, { signal: firstRequest.signal, priority: true });
  assert.equal(worker.activeTasks, 1);
  firstRequest.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.deepEqual(messages[1], { type: 'cancel_generation', id: 20 });
  assert.equal(worker.activeTasks, 0);
  assert.deepEqual(Object.keys(queue), []);

  const next = run(worker, 'New position', 'paul', {}, { priority: true });
  assert.equal(messages[2].isPriority, true);
  queue[21].resolve('rendered');
  assert.equal(await next, 'rendered');
  assert.equal(worker.activeTasks, 0);
});

test('a cold runway checks earlier and current slots again when the decoder changes', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  const opening = audio.match(/export function prepareNarrationRunway\([\s\S]*?\r?\n\}\r?\nwindow\.prepareNarrationRunway/)?.[0]
    ?.replace('export ', '').replace(/\r?\nwindow\.prepareNarrationRunway$/, '');
  assert.ok(opening);
  const run = new Function(`
    const document = { hidden: false };
    const ctx = { key: 'story', engine: 'pocket' };
    const positions = [ { p: 0 }, { p: 1 } ];
    let decoder = 'fp16';
    let loads = 0;
    let renders = 0;
    let _runwayGen = 0;
    let _runwayPromise = null;
    let _runwayPromiseKey = null;
    let _runwayController = null;
    let _runway = null;
    const checked = [];
    const _runwayContext = () => ctx;
    const _runwaySlots = () => positions;
    const _prosodyCacheTagVariants = () => [decoder];
    const _runwaySlotCached = async (_ctx, slot) => {
      checked.push([slot.p, decoder]);
      return decoder === 'int8' || slot.p === 0;
    };
    const resolveVoiceWithSentiment = () => 'paul';
    const _ensurePocketBackendOptimizedForVoice = async () => {};
    const _loadPocketEngine = async () => { loads++; decoder = 'int8'; };
    const _publishRunway = (_ctx, fields) => (_runway = fields);
    const window = { generateChunk: async () => { renders++; return null; } };
    ${opening}
    return async () => ({ state: await prepareNarrationRunway({target: 2}), checked, loads, renders });
  `)();
  const result = await run();
  assert.equal(result.state.ready, 2);
  assert.deepEqual(result.checked, [[0, 'fp16'], [1, 'fp16'], [0, 'int8'], [1, 'int8']]);
  assert.equal(result.loads, 1);
  assert.equal(result.renders, 0);
});
