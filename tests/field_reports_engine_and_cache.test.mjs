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
  const storage = {
    getItem(key) {
      if (key === policy.NARRATION_ENGINE_OVERRIDE_KEY) return 'pocket';
      if (key === policy.POCKET_DEVICE_SETUP_KEY) {
        return JSON.stringify({ version: 2, completedAt: 1, memory: { measured: true, headroomMb: 512 } });
      }
      return null;
    },
  };
  const desktop = { capability: { platform: 'desktop' } };
  const honoured = policy.selectNarrationEngine({ ...desktop, storage });
  assert.equal(honoured.engine, 'pocket');
  assert.equal(honoured.automatic, false);

  const automatic = policy.selectNarrationEngine({ ...desktop, ignoreOverride: true, storage });
  assert.equal(automatic.engine, 'webspeech');
  assert.equal(automatic.automatic, true);
  assert.match(automatic.reason, /measured 512 MB/);
  assert.equal(policy.selectNarrationEngine({ ...desktop, storage: null }).engine, 'pocket');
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

test('a retry does not synthesize after Pocket falls back to Device Voice', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  assert.match(audio, /const retryEngine = _resolveActiveEngine\(\);\s*if \(!_isNeuralEngine\(retryEngine\)\) return null;/);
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

test('Pocket only uses the response Content-Length to size model downloads', async () => {
  const worker = await read('public/assets/js/pocket_worker.js');
  assert.match(worker, /headers\.get\('Content-Length'\)/i);
});
// ── Kitten on half the threads Pocket gets ──────────────────────────────────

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
