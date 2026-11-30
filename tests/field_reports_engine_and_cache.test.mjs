// Field reports from a desktop session and a Pixel 6 Pro, 2026-09-03, with the
// device's own diagnostic export as evidence.
//
// Theme: three of the six are one sentence disagreeing with another sentence
// about the same fact -- a label that could not see the measurement beside it,
// a "device test" that read back the answer it was meant to produce, and a
// retry that replayed a route the engine underneath it had already left.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const policy = await import('../public/assets/js/pocket_backend_policy.js');

// ── "Automatic - Kokoro on this device" on a phone that resolves to Pocket ──

test('ignoreOverride suppresses the manual choice without blinding the measurement', () => {
  // `override: null` cannot express "ignore the manual choice" -- `??` falls
  // through on null, straight back to storage. The only way to suppress it was
  // `storage: null`, which also hid the measured headroom the ladder turns on.
  const storage = { getItem: (key) => (String(key).includes('override') ? 'kokoro' : null) };
  const pixel = {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
    deviceMemory: 4,
    hardwareConcurrency: 8,
    memoryHeadroomMb: 1024,
  };

  const honoured = policy.selectNarrationEngine({ ...pixel, storage });
  assert.equal(honoured.engine, 'kokoro');
  assert.equal(honoured.automatic, false, 'a manual choice is still a manual choice');

  const automatic = policy.selectNarrationEngine({ ...pixel, ignoreOverride: true, storage });
  assert.equal(automatic.engine, 'pocket', 'the measurement decides when the override is ignored');
  assert.equal(automatic.automatic, true);
  assert.match(automatic.reason, /measured 1024 MB/);

  // The old shape, reproduced: suppressing the override by removing storage
  // takes the headroom with it and lands on the wrong tier.
  const blinded = policy.selectNarrationEngine({
    userAgent: pixel.userAgent, deviceMemory: 4, override: null, storage: null,
  });
  assert.equal(blinded.engine, 'kokoro', 'this is the answer the label used to show');
});

test('a device test measures rather than echoing the manual choice', async () => {
  // Reported: "Re-run device test always recommends the audio engine I have it
  // manually set to." It passed storage and no override, so it read the choice
  // back out ("Chosen in Settings.") -- and wrote it into the device record as
  // narrationEngine, turning a preference into the stored measurement.
  const source = await read('public/assets/js/device_setup.js');
  const call = source.slice(
    source.indexOf('const narration = selectNarrationEngine({'),
    source.indexOf('const record = writePocketDeviceSetup('),
  );
  assert.match(call, /ignoreOverride: true/);
  assert.match(call, /memoryHeadroomMb: memory\.measured/, 'the probe it just ran must still reach it');
});

// ── A retry that outlived its engine ────────────────────────────────────────

test('the quality-guard retry re-resolves the route after the engine reload', async () => {
  // From the device diagnostic:
  //   quality guard retrying...  voice: expr-voice-3-f  first: "Pocket backend reset"
  //   Pocket runtime: WASM ... 4 WASM threads
  //   WASM decode-block4 core active (83MB).
  //   rejected both attempts. qualityReason: "Unknown built-in voice: expr-voice-3-f"
  // expr-voice-3-f is a Kitten voice; "Unknown built-in voice" is thrown by
  // pocket_worker.js. The retry rebuilds whatever engine is active now and then
  // replayed a route belonging to the one that just went away.
  const source = await read('public/assets/js/audio_core.js');
  const generate = source.match(/window\.generateChunk = async function[\s\S]*?\n};/)?.[0] || '';
  assert.ok(generate.length > 1000, 'generateChunk must be locatable');

  const reloadAt = generate.indexOf('await _loadPocketEngine();');
  const resolveAt = generate.indexOf('const retryEngine = _resolveActiveEngine();');
  const attemptAt = generate.indexOf('_generatePocketAttempt(null, text, retryRoute, level)');
  assert.ok(reloadAt !== -1 && resolveAt !== -1 && attemptAt !== -1);
  assert.ok(reloadAt < resolveAt, 'resolved AFTER the reload, or it learns nothing');
  assert.ok(resolveAt < attemptAt);
  assert.match(generate, /retryEngine === route\.engine\s*\n?\s*\? route/,
    'an unchanged engine must keep its route, emotion plan and all');
});

// ── Play on a short runway ──────────────────────────────────────────────────

test('Play on a short runway prepares it instead of reporting a shortfall', async () => {
  // Reported on both platforms: stop caching, press Play before 20/20, and
  // Virtue reported the shortfall forever. That gate (a cache-job count from
  // the start of the story) is gone; the starting runway is now the ten
  // paragraphs from the reading position, and a held-back Play is what starts
  // rendering them.
  const source = await read('public/assets/js/audio_core.js');
  const toggle = source.slice(
    source.indexOf('export function togglePlayState'),
    source.indexOf('window.togglePlayState = togglePlayState;'),
  );
  assert.doesNotMatch(toggle, /isPlaybackReadyForStory|Still securing the text/);
  const isolationAt = toggle.indexOf("requestPocketNarrationIsolation?.('playback'");
  const gateAt = toggle.indexOf('!isNarrationRunwayReady()');
  const playAt = toggle.indexOf('window.isPlaying = !window.isPlaying');
  assert.ok(isolationAt !== -1 && gateAt > isolationAt, 'prepared in the fast session, after the reload');
  assert.ok(playAt > gateAt, 'and before playback starts');
  const gate = toggle.slice(gateAt, playAt);
  assert.match(gate, /prepareNarrationRunway\(\);[\s\S]*?return;/, 'held back, and preparing');
  assert.match(toggle, /if \(!resumePausedPocketAudio && !bypass && !isNarrationRunwayReady\(\)\)/,
    'resuming a paused clip and a mid-listen voice switch are exempt');
  assert.match(source, /export const NARRATION_START_RUNWAY = 10;/);
});

// ── A rating beat for something that was not a rating ───────────────────────

// ── The download that looked like a dead worker ─────────────────────────────

test('a model download reports progress and cannot stall forever', async () => {
  // Reported: Kokoro hangs at 0 paragraphs while Kitten and Pocket cache fine.
  // fetchBuffer's timeout wrapped fetch() alone, which resolves at the response
  // HEADERS -- so the body read had no deadline, and nothing was posted for its
  // whole duration. audio_core allows 75 s of worker silence; on the reporting
  // device's own "4g / 10 Mbps" the 86 MB Kokoro model is ~69 s of it, against
  // ~19 s for Kitten's 23.8 MB.
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /const WORKER_SILENCE_TIMEOUT_MS = 75000;/,
    'the budget these downloads have to fit inside');

  for (const file of ['public/assets/js/kokoro_worker.js']) {
    const source = await read(file);
    const fetchBuffer = source.slice(
      source.indexOf('async function fetchBuffer(url, label)'),
      source.indexOf('async function loadOrtRuntime()'),
    );
    assert.ok(fetchBuffer.length > 400, `${file}: fetchBuffer must be locatable`);
    assert.match(fetchBuffer, /withTimeout\(\s*\n?\s*reader\.read\(\), STREAM_IDLE_TIMEOUT_MS/,
      `${file}: the body read needs its own deadline`);
    assert.match(fetchBuffer, /loadedBytes: filled/, `${file}: progress is proof of life`);
    assert.match(fetchBuffer, /totalBytes: out\.byteLength/);
    assert.match(fetchBuffer, /STREAM_PROGRESS_INTERVAL_MS/, `${file}: throttled, not per chunk`);
    // An idle timeout, not a transfer budget: a slow connection must finish.
    const idle = Number(source.match(/const STREAM_IDLE_TIMEOUT_MS = (\d+);/)?.[1]);
    const total = Number(source.match(/const FETCH_TIMEOUT_MS = (\d+);/)?.[1]);
    assert.ok(idle > 0 && idle < total, `${file}: idle ${idle} must be well under ${total}`);
  }
});

// ── Kitten on half the threads Pocket gets ──────────────────────────────────

test('the StyleTTS2 workers take the thread count the policy already sends', async () => {
  // Reported: "Kitten TTS caching performance speed doesn't seem much better
  // than Pocket TTS on this device" -- a Pixel 6 Pro. The diagnostic:
  //   Pocket runtime: WASM relaxed-simd-minimal-ort, 4 WASM threads
  //   Kitten runtime: threaded WASM x2
  // A 15M-parameter model ran on half the threads the 100M+ autoregressive one
  // got. wasmThreadCount was already in the init message and both workers
  // answered with their own Math.min(2, cores) instead -- the same shape as
  // constrainedMemoryMode, which their own comments record being dropped here.
  for (const file of ['public/assets/js/kokoro_worker.js']) {
    const source = await read(file);
    assert.doesNotMatch(source, /numThreads = isolated \? Math\.min\(2, self\.navigator/,
      `${file} must not hardcode the cap any more`);
    assert.match(source, /requestedThreadCount = Number\(data\.wasmThreadCount\) \|\| 0;/,
      `${file} must read what the main thread sends`);
    assert.match(source, /const MAX_WASM_THREADS = 4;/, `${file} keeps a ceiling`);
    assert.match(source, /Math\.max\(1, Math\.min\(MAX_WASM_THREADS, requested \|\| fallback\)\)/);
    // A worker started without an init payload (the measurement tools construct
    // these directly) still gets the conservative pair.
    assert.match(source, /const fallback = Math\.min\(2, self\.navigator\?\.hardwareConcurrency \|\| 1\);/,
      `${file} keeps a fallback`);
  }
});

test('the StyleTTS2 plan stub carries a real thread count', async () => {
  // It was a hardcoded `threadCount: 1` that nothing read. The moment the
  // workers started reading it, that placeholder would have taken a Pixel from
  // two threads to one -- a regression dressed as a fix.
  const source = await read('public/assets/js/audio_core.js');
  const stub = source.slice(
    source.indexOf('const backendPlan = _isStyleTts2Engine(engine)'),
    source.indexOf('const vendor = _gpuVendor'),
  );
  assert.doesNotMatch(stub, /threadCount: 1,/);
  // Wrapped since: a desktop with eight or more cores gets four threads for
  // Kokoro (the policy's flat 2 left it rendering at the speed of speech).
  assert.match(stub, /threadCount: _styleTts2ThreadCount\(recommendedWasmThreadCount\(\{/);
  // The reason the stub exists at all must survive: the planner may appear only
  // as the OTHER branch of the ternary, never inside the StyleTTS2 one.
  const styleBranch = stub.slice(0, stub.indexOf(': await _preparePocketBackendPlan()'));
  assert.ok(styleBranch.length > 200, 'the StyleTTS2 branch must be locatable');
  assert.doesNotMatch(styleBranch, /_preparePocketBackendPlan/,
    'the WebGPU planner stays skipped for an engine with no WebGPU variant');
  assert.match(stub, /: await _preparePocketBackendPlan\(\);/,
    'and still runs for Pocket, which does have one');
});

test('raising the ceiling moves only flagship Androids', () => {
  // The flat cap was written for iPhone memory pressure, and the policy already
  // encodes that caution per platform -- so deferring to it keeps every device
  // the cap was protecting exactly where it was.
  const at = (options) => Math.max(1, Math.min(4, policy.recommendedWasmThreadCount(options)));
  const isolated = { crossOriginIsolated: true };

  assert.equal(at({ ...isolated, platform: 'ios', mobile: true, hardwareConcurrency: 4 }), 2,
    'iOS: two performance cores, extra threads stall the per-layer barrier');
  assert.equal(at({ ...isolated, platform: 'android', mobile: true, hardwareConcurrency: 8, memoryGb: 4 }), 2,
    'budget Android: 8 logical cores, 2 big ones');
  assert.equal(at({ ...isolated, platform: 'android', mobile: true, hardwareConcurrency: 8, memoryGb: 8, saveData: true }), 2,
    'Data Saver stays conservative');
  assert.equal(at({ ...isolated, platform: 'desktop', hardwareConcurrency: 16 }), 2,
    'desktop is unchanged');
  assert.equal(at({ ...isolated, platform: 'android', mobile: true, hardwareConcurrency: 8, memoryGb: 8, lowMemoryMode: true }), 1,
    'low-memory mode now tightens below the old flat 2');

  assert.equal(at({ ...isolated, platform: 'android', mobile: true, hardwareConcurrency: 8, memoryGb: 8 }), 4,
    'the reported device, and the only class that moves');
});

test('a wider thread count cannot change the cache worker count', () => {
  // recommendedPocketCacheWorkerCount gates on hardwareConcurrency against
  // Math.max(8, wasmThreads * 2), so anything up to 4 threads is absorbed by
  // the constant. Worth pinning: this is the one place the two numbers meet.
  const base = {
    throughputMode: true, backend: 'wasm', platform: 'desktop', constrained: false,
    crossOriginIsolated: true, deviceMemory: 16, hardwareConcurrency: 8,
  };
  for (const wasmThreads of [1, 2, 4]) {
    assert.equal(policy.recommendedPocketCacheWorkerCount({ ...base, wasmThreads }),
      policy.POCKET_MAX_CACHE_WORKERS, `wasmThreads ${wasmThreads} must not change the pool`);
  }
});
