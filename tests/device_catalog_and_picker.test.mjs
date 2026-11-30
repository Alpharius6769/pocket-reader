// The support floor: an iPhone 16 or newer, or a comparable Android phone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const catalog = await import('../public/assets/js/device_catalog.js');
const policy = await import('../public/assets/js/pocket_backend_policy.js');

const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const memoryStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
};

// ── The catalogue itself ────────────────────────────────────────────────────

test('every catalogue entry is well formed', () => {
  const ids = new Set();
  for (const entry of catalog.DEVICE_CATALOG) {
    assert.ok(entry.id && !ids.has(entry.id), `duplicate or missing id: ${entry.id}`);
    ids.add(entry.id);
    assert.ok(entry.label, `${entry.id} needs a label`);
    assert.ok(Number(entry.ramGb) > 0, `${entry.id} needs RAM`);
    assert.ok(['ios', 'android'].includes(entry.platform), `${entry.id} platform`);
    assert.ok(catalog.deviceById(entry.id) === entry, `${entry.id} must be findable`);
    if (entry.geometry) assert.match(entry.geometry, /^\d+x\d+$/, `${entry.id} geometry`);
  }
  assert.ok(ids.size > 40, 'the catalogue must actually cover the range');
});

// ── The precedence rule ─────────────────────────────────────────────────────

const iphone = (extra = {}) => policy.selectNarrationEngine({
  capability: { platform: 'ios' },
  userAgent: IOS_UA,
  screenWidth: 393,
  screenHeight: 852,
  devicePixelRatio: 3,
  hardwareConcurrency: 4,
  storage: null,
  ...extra,
});

test('a manual Settings choice still outranks everything', () => {
  const chosen = iphone({ declaredDeviceId: 'iphone-13', override: 'pocket' });
  assert.equal(chosen.engine, 'pocket');
  assert.equal(chosen.automatic, false);
  assert.match(chosen.reason, /Chosen in Settings/);
});

// ── Storage and invalidation ────────────────────────────────────────────────

test('a declared model is device-local and dies with the hardware', () => {
  const storage = memoryStorage();
  const here = policy.deviceFingerprint({
    platform: 'ios', screenWidth: 393, screenHeight: 852, devicePixelRatio: 3, hardwareConcurrency: 4,
  });
  assert.equal(here, 'ios|393x852|3|4');

  policy.writeDeclaredDevice(storage, 'iphone-15-pro', here);
  assert.equal(policy.readDeclaredDevice(storage, here)?.id, 'iphone-15-pro');

  // A backup restored onto a different phone must not carry a claim about the
  // old one -- that is the exact failure the ceiling exists to prevent.
  const elsewhere = policy.deviceFingerprint({
    platform: 'ios', screenWidth: 440, screenHeight: 956, devicePixelRatio: 3, hardwareConcurrency: 4,
  });
  assert.equal(policy.readDeclaredDevice(storage, elsewhere), null);

  // Rotation must NOT invalidate it: the key is built from the sorted geometry.
  const rotated = policy.deviceFingerprint({
    platform: 'ios', screenWidth: 852, screenHeight: 393, devicePixelRatio: 3, hardwareConcurrency: 4,
  });
  assert.equal(rotated, here);

  // How the picker actually clears a declaration (device_setup.js passes '' when
  // no model is chosen). clearDeclaredDevice was a second, unused way to do the
  // same thing and was removed in the 2026-09-04 audit.
  policy.writeDeclaredDevice(storage, '', here);
  assert.equal(policy.readDeclaredDevice(storage, here), null);
  // An id the catalogue does not know is refused rather than stored.
  assert.equal(policy.writeDeclaredDevice(storage, 'iphone-99-ultra', here), null);
});

test('the declared model never reaches the saved profile', async () => {
  // It describes THIS handset. Syncing it would carry a claim about hardware
  // the other device does not have.
  const source = await read('public/assets/js/pocket_backend_policy.js');
  assert.match(source, /export const DECLARED_DEVICE_KEY = 'pr_declared_device_v1';/);
  for (const file of ['public/assets/js/library_core.js', 'public/assets/js/library_manager.js']) {
    const text = await read(file);
    assert.doesNotMatch(text, /declaredDevice|pr_declared_device/i, `${file} must not carry it`);
  }
});

// ── The picker ──────────────────────────────────────────────────────────────

// ── Setup wiring ────────────────────────────────────────────────────────────

test('a slow link is reported rather than looking like a hang', async () => {
  // Measured in the field at 1.7 Mbps: Kokoro's 86 MB model is about seven
  // minutes before a word is spoken, and that used to be indistinguishable from
  // the stall it really was. The engine choice is unaffected -- a slow link
  // says nothing about what a device can RUN.
  //
  // device_setup.js touches document at module scope, so the arithmetic is
  // checked against the source rather than by importing it.
  const source = await read('public/assets/js/device_setup.js');
  const fn = source.slice(
    source.indexOf('export function estimateModelDownloadSeconds'),
    source.indexOf('export async function runPocketDeviceDiagnostics'),
  );
  const sizes = Object.fromEntries(
    [...fn.matchAll(/(kokoro|pocket): (\d+)/g)].map((m) => [m[1], Number(m[2])]),
  );
  assert.equal(sizes.kokoro, 86, 'the model this was reported against');
  assert.ok(sizes.kokoro < sizes.pocket);
  // megabytes * 8 / mbps, in seconds.
  assert.match(fn, /\(megabytes \* 8\) \/ mbps/);
  assert.equal(Math.round((sizes.kokoro * 8) / 1.7), 405, 'about seven minutes at 1.7 Mbps');

  // Only surfaced when it is long enough to be mistaken for a stall.
  const label = source.slice(source.indexOf('const seconds = estimateModelDownloadSeconds'), source.indexOf('${download}`'));
  assert.match(label, /seconds >= 90/);
  assert.match(label, /first download about/);
});

// ── An iPhone 13 told it was running one thread ─────────────────────────────

test('the StyleTTS2 plan publishes its thread count to the runtime object', async () => {
  // Reported from an iPhone 13: "Slow 1-thread mode (isolation off)" on a device
  // that runs two performance-core threads -- and which the catalogue has just
  // moved to Kitten, i.e. onto the StyleTTS2 path where this goes wrong.
  //
  // _pocketBackendRuntime.threadCount is only written by
  // _preparePocketBackendPlan, and that planner is deliberately skipped for
  // Kokoro and Kitten. The stub that replaces it computes the real count and
  // hands it to the worker, but never wrote it back -- so the runtime object
  // kept the 1 from its own declaration, and every user-facing surface reads
  // the runtime object.
  const source = await read('public/assets/js/audio_core.js');
  assert.match(source, /^ {2}threadCount: 1,$/m, 'the declared default this used to be stuck on');

  const load = source.slice(
    source.indexOf('const backendPlan = _isStyleTts2Engine(engine)'),
    source.indexOf('const ENGINE_LOAD_LABELS'),
  );
  assert.match(load, /if \(_isStyleTts2Engine\(engine\)\) \{\s*\n\s*Object\.assign\(_pocketBackendRuntime, \{/);
  assert.match(load, /threadCount: backendPlan\.threadCount,/);
});

test('the worker\'s own thread count is believed over the plan\'s intention', async () => {
  // Both StyleTTS2 workers report ort.env.wasm.numThreads in init_done
  // telemetry -- with a comment recording that this same bug was fixed once
  // INSIDE the worker. The main thread merged telemetry on 'backend_selected'
  // and 'backend_status', which is what Pocket sends, and ignored it on
  // 'init_done', which is what StyleTTS2 sends.
  for (const file of ['public/assets/js/kokoro_worker.js']) {
    const worker = await read(file);
    assert.match(worker, /threads: ort\?\.env\?\.wasm\?\.numThreads \|\| 1,/, `${file} reports its real count`);
  }
  const source = await read('public/assets/js/audio_core.js');
  const branch = source.slice(
    source.indexOf("} else if (data.type === 'init_done' || data.type === 'ready'"),
    source.indexOf('if (!workerObj.ready) {'),
  );
  assert.match(branch, /data\.telemetry && typeof data\.telemetry === 'object'/);
  assert.match(branch, /threadCount: Number\(telemetry\.threads \|\| _pocketBackendRuntime\.threadCount \|\| 1\)/);
  // Pocket posts init_done with no telemetry at all, so this is a no-op there.
  const pocket = await read('public/assets/js/pocket_worker.js');
  assert.match(pocket, /postMessage\(\{ type: 'init_done' \}\);/);
});

test('the runtime label stops blaming isolation for a thread count', async () => {
  // `!isolated || threads <= 1` printed "(isolation off)" whenever EITHER was
  // true, so a properly isolated single-threaded session accused the browser of
  // something that was not happening -- and that is the half a reader acts on.
  const source = await read('public/assets/js/buffer_manager.js');
  const label = source.slice(
    source.indexOf('function _narrationRuntimeLabel'),
    source.indexOf('function _minimumPlaybackReadyCount'),
  );
  assert.doesNotMatch(label, /!isolated \|\| threads <= 1/, 'two conditions, two messages');
  assert.match(label, /if \(!_isolationReady\(\)\) \{\s*\n\s*return 'Slow 1-thread mode \(isolation off\)/);
  assert.match(label, /if \(threads <= 1\) \{\s*\n\s*return 'Slow 1-thread mode —/);
  assert.match(label, /Threaded WASM ×\$\{threads\}/);
});

test('an isolated iPhone gets the two threads it is capable of', () => {
  // iOS reports a constant hardwareConcurrency of 4 for anti-fingerprinting but
  // has two performance cores; extra threads land on the E-cores and stall
  // ORT's per-layer barrier. So 2 is the right answer, and 2 is what the
  // StyleTTS2 workers now ask ORT for.
  const iosIsolated = { crossOriginIsolated: true, platform: 'ios', mobile: true, hardwareConcurrency: 4 };
  assert.equal(policy.recommendedWasmThreadCount(iosIsolated), 2);
  // Without isolation there is no SharedArrayBuffer, so one thread is correct
  // and the "(isolation off)" message is the true one.
  assert.equal(policy.recommendedWasmThreadCount({ ...iosIsolated, crossOriginIsolated: false }), 1);
});

// ── Re-running the device test on an iPhone 13 ──────────────────────────────

// ── Signals that must survive the session that measured them ────────────────

const setupRecord = (extra = {}) => {
  const map = new Map();
  map.set('pr_device_setup_v2', JSON.stringify({
    version: 2, completedAt: Date.now(),
    capability: { platform: 'ios' }, memory: { measured: false, headroomMb: 0 },
    ...extra,
  }));
  return { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
};


// ── The floor ───────────────────────────────────────────────────────────────

const iosSupport = (w, h, declaredId = '') => catalog.deviceSupport({ platform: 'ios', screenWidth: w, screenHeight: h, declaredId }).status;

test('an iPhone below 16 is refused, one at or above it is not, and a shared size is asked about', () => {
  for (const [w, h] of [[375, 667], [375, 812], [414, 896], [428, 926], [320, 568]]) {
    assert.equal(iosSupport(w, h), 'unsupported', `${w}x${h}`);
  }
  for (const [w, h] of [[402, 874], [440, 956], [420, 912], [411, 900]]) {
    assert.equal(iosSupport(w, h), 'supported', `${w}x${h}`);
  }
  for (const [w, h] of [[390, 844], [393, 852], [430, 932]]) {
    assert.equal(iosSupport(w, h), 'ask', `${w}x${h}`);
    assert.equal(iosSupport(h, w), 'ask', 'rotation changes nothing');
  }
  assert.equal(iosSupport(393, 852, 'iphone-16'), 'supported');
  assert.equal(iosSupport(393, 852, 'iphone-15-pro'), 'unsupported', '8 GB, but older than the floor');
  assert.equal(iosSupport(390, 844, 'iphone-16e'), 'supported');
});

test('a refusal by screen size can be contested, because Display Zoom reports an older phone', () => {
  const refused = catalog.deviceSupport({ platform: 'ios', screenWidth: 375, screenHeight: 812 });
  assert.ok(refused.options.some((o) => o.id === 'iphone-newer'));
  assert.equal(iosSupport(375, 812, 'iphone-newer'), 'supported');
  assert.equal(iosSupport(375, 812, 'iphone-older'), 'unsupported');
});

test('every answer offered is one the catalogue can judge', () => {
  for (const signals of [
    { platform: 'ios', screenWidth: 393, screenHeight: 852 },
    { platform: 'ios', isIpad: true, screenWidth: 820, screenHeight: 1180 },
    { platform: 'android' },
  ]) {
    const { options, status } = catalog.deviceSupport(signals);
    assert.equal(status, 'ask');
    const verdicts = options.map((o) => catalog.deviceSupport({ ...signals, declaredId: o.id }).status);
    assert.ok(verdicts.includes('supported') && verdicts.includes('unsupported'));
    assert.ok(!verdicts.includes('ask'));
  }
});

test('Android is judged by model, then memory, then the reader', () => {
  const s = (model, deviceMemory = 8) => catalog.deviceSupport({ platform: 'android', model, deviceMemory }).status;
  for (const m of ['Pixel 9', 'Pixel 9a', 'Pixel 10 Pro XL', 'SM-S921B', 'SM-S928U', 'SM-S721B', 'SM-S938B', 'SM-F956U', 'SM-F741B', 'SM-F966B', 'OnePlus 13', 'vivo X200']) {
    assert.equal(s(m), 'supported', m);
  }
  for (const m of ['Pixel 6 Pro', 'Pixel 8a', 'Pixel Fold', 'SM-G991U', 'SM-S918B', 'SM-S711B', 'SM-A556B', 'SM-F946B', 'SM-F731U', 'moto g power', 'OnePlus 11', 'vivo X90']) {
    assert.equal(s(m), 'unsupported', m);
  }
  assert.equal(s('CPH9999', 4), 'unsupported', 'an unlisted model with too little memory');
  assert.equal(s('CPH9999', 8), 'ask');
  assert.equal(s('', 0), 'ask', 'Firefox reports neither');
});

test('a computer is never gated', () => {
  assert.equal(catalog.deviceSupport({ platform: 'desktop', screenWidth: 375, screenHeight: 667 }).status, 'supported');
  const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/156 Safari/537.36';
  assert.equal(policy.classifyPocketDeviceSupport({ userAgent: DESKTOP, storage: null }).status, 'supported');
});

test('a supported phone gets Pocket, and steps down only after losing the page repeatedly', () => {
  const choose = (lost, extra = {}) => policy.selectNarrationEngine({
    userAgent: IOS_UA, screenWidth: 393, screenHeight: 852,
    storage: { getItem: (k) => (k === policy.POCKET_LOAD_MARK_KEY ? JSON.stringify({ lost }) : null) }, ...extra,
  }).engine;
  assert.equal(choose(0), 'pocket');
  assert.equal(choose(policy.POCKET_LIGHT_AFTER_LOST_LOADS), 'pocket', 'lighter models first');
  assert.equal(choose(policy.POCKET_GIVE_UP_AFTER_LOST_LOADS), 'kokoro');
  assert.equal(choose(0, { lowMemoryMode: true }), 'kokoro');
  assert.equal(policy.readLostPocketLoads(null), 0);
});

test('a load that loses the page leaves a mark, and an orderly exit does not', async () => {
  const audio = (await read('public/assets/js/audio_core.js')).replace(/\r\n/g, '\n');
  const source = audio.slice(audio.indexOf('let _pocketLoadMarked = false;'), audio.indexOf("window.addEventListener('pagehide', () => _endPocketLoad(false));"));
  const storage = memoryStorage();
  const page = () => new Function('localStorage', 'POCKET_LOAD_MARK_KEY', 'POCKET_LIGHT_AFTER_LOST_LOADS',
    `${source}\nreturn { begin: _beginPocketLoad, end: _endPocketLoad };`)(storage, policy.POCKET_LOAD_MARK_KEY, policy.POCKET_LIGHT_AFTER_LOST_LOADS);
  const lost = () => policy.readLostPocketLoads(storage);
  let p = page(); p.begin(); p.end(false);           // closed by the reader
  p = page(); p.begin(); assert.equal(lost(), 0);    // and killed here
  p = page(); p.begin(); assert.equal(lost(), 1); p.end(true);
  assert.equal(lost(), 0, 'a finished full-quality load settles it');
  p = page(); p.begin(); p = page(); p.begin(); p = page(); p.begin();
  assert.equal(lost(), 2);
  p.end(true);
  assert.equal(lost(), 2, 'finishing on the lighter set does not bring the heavy one back');
});

test('the gate runs before the app opens and never loses a library', async () => {
  const main = await read('web/src/main.ts');
  assert.ok(main.indexOf('bridge.deviceSupport()') < main.indexOf('mount(App'));
  const gate = await read('web/src/lib/components/DeviceGate.svelte');
  assert.match(gate, /exportBackup\(\)/);
  assert.match(gate, /That is not my device/);
});

test('phones are not put through the memory probe', async () => {
  const setup = await read('public/assets/js/device_setup.js');
  assert.match(setup, /if \(capability\.platform === 'desktop'\) \{\s*setSetupProgress\(62/);
});
