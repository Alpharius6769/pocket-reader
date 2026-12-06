// Browser-level reliability harness for the real buffer manager + IndexedDB.
// It verifies lazy model startup, cache-hit replay, the 20-paragraph runway,
// and cancellation isolation without downloading the production TTS models.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { resolve, extname, sep as pathSeparator } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, webkit } = require('../tests/webkit-smoke/node_modules/playwright');
const useWebKit = process.argv.includes('--webkit');
const root = resolve('public');
const chrome = resolve(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe');
statSync(root);
if (!useWebKit && process.platform === 'win32') statSync(chrome);

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const shell = `<!doctype html><meta charset="utf-8"><body>
  <div id="reader-buffer-container"><div id="reader-buffer-fill"></div>
    <span id="reader-buffer-text"></span><span id="reader-buffer-eta"></span>
    <button id="cache-pause-btn"></button><button id="cache-resume-btn"></button>
  </div>
  <div id="away-mode-bar"></div>
  <div id="caching-progress-modal"><span id="caching-progress-text"></span>
    <div id="caching-progress-fill"></div><span id="caching-progress-stats"></span>
    <button id="caching-progress-dismiss-btn"></button>
  </div>
  <button id="away-queue-minimize-btn"></button><span id="away-queue-hint"></span>
  <select id="voice-selector"><option value="alba" selected>Alba</option></select>
  <select id="voice-engine-select"><option value="pocket" selected>Pocket</option></select>
</body>`;

const server = createServer((request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cache-Control': 'no-store',
      });
      response.end(shell);
      return;
    }
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }
    const path = resolve(root, `.${decodeURIComponent(url.pathname)}`);
    if (!path.startsWith(`${root}${pathSeparator}`)) throw new Error('invalid path');
    const body = readFileSync(path);
    response.writeHead(200, {
      'Content-Type': mime[extname(path)] || 'application/octet-stream',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    });
    response.end(body);
  } catch (error) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    console.error(error);
    response.end('could not serve that file');
  }
});

await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;

try {
  browser = await (useWebKit ? webkit : chromium).launch({
    headless: true,
    ...(!useWebKit && process.platform === 'win32' ? { executablePath: chrome } : {}),
  });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.stack || String(error)));
  await page.goto(origin, { waitUntil: 'load' });

  const result = await page.evaluate(async () => {
    let hidden = false;
    Object.defineProperties(document, {
      hidden: { configurable: true, get: () => hidden },
      visibilityState: { configurable: true, get: () => hidden ? 'hidden' : 'visible' },
    });
    const setHidden = (value) => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    await new Promise((resolveDelete, rejectDelete) => {
      const request = indexedDB.deleteDatabase('PocketReaderDB');
      request.onsuccess = () => resolveDelete();
      request.onerror = () => rejectDelete(request.error);
      request.onblocked = () => rejectDelete(new Error('IndexedDB delete blocked'));
    });

    window.HARD_CAP_WORKERS = 1;
    window.DEFAULT_MAX_WORKERS = 1;
    window.POCKET_VOICES = ['alba'];
    window.POCKET_DEFAULT_VOICE = 'alba';
    window.userProfile = { settings: { voiceEngine: 'pocket', maxWorkers: 1 }, library: [] };
    window._resolveActiveEngine = () => 'pocket';
    window.resolveVoiceWithSentiment = (_engine, voice) => voice;
    window._prosodyCacheTag = () => '';
    window._prosodyCacheTagVariants = () => [''];
    window.getStoryStableKey = (story) => story.storyKey || story.title;
    window.findLibraryStoryByRef = () => null;
    window.renderAwayModeUI = () => {};
    window.updatePlayButtons = () => {};
    window.updateReaderDrawerStatus = () => {};
    window.stopBgKeepAlive = () => {};
    window.startBgKeepAlive = () => {};
    window.trimPocketCacheWorkerPool = () => {};
    window.preparePocketCacheWorkerPool = async () => 1;
    window.isPocketDeviceMemorySafeMode = () => false;
    window.Diagnostics = { log() {} };
    window._pocketBackendRuntime = { selectedBackend: 'wasm', threadCount: 1 };

    let ensureCalls = 0;
    let synthDelay = 0;
    window.ensurePocketBackendOptimized = async () => { ensureCalls += 1; };
    window.generateChunk = async () => {
      if (synthDelay) await new Promise((resolveDelay) => setTimeout(resolveDelay, synthDelay));
      return new Blob([new Uint8Array(256)], { type: 'audio/wav' });
    };

    const storageModule = await import('/assets/js/storage_core.js?v=storage-v85');
    await import('/assets/js/buffer_manager.js?v=buffer-v186');
    window.BufferManager.initUI();

    const repaired = storageModule.normalizeStoryChapters([{
      title: 'Chapter 1: Test',
      paragraphs: [
        'Test Story\nPosted originally on the Archive of Our Own',
        'Chapter Notes\nThanks to my beta readers.',
        'See the end of the chapter for more notes\nThe first real sentence.',
        'The second real sentence.',
        'Chapter End Notes\nThanks for reading.',
      ],
    }], { title: 'Test Story', author: 'Test Author' });
    const repairedText = repaired.flatMap((chapter) => chapter.paragraphs).join('\n');

    const makeStory = (key, count) => ({
      title: key,
      storyKey: key,
      author: 'Test',
      chapters: [{ title: 'Chapter 1', paragraphs: Array.from({ length: count }, (_, i) => `Paragraph ${i + 1} has enough story words to narrate.`) }],
    });
    const waitComplete = async (label) => {
      const started = Date.now();
      while (Date.now() - started < 15000) {
        if (!window.BufferManager.isActive
            && window.BufferManager.cachedCount === window.BufferManager.totalToCache) return;
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      throw new Error(`Cache did not complete (${label}): ${window.BufferManager.cachedCount}/${window.BufferManager.totalToCache}, ${document.querySelector('#caching-progress-text')?.textContent}`);
    };

    const storyA = makeStory('browser-cache-story-a', 22);
    window.currentStory = storyA;
    await window.BufferManager.start('Normal');
    await waitComplete('cold');
    const cold = {
      ensureCalls,
      ready: window.BufferManager.getReadyCount(),
      playbackReady: window.BufferManager.isPlaybackReadyForStory(storyA),
    };

    ensureCalls = 0;
    await window.BufferManager.start('Normal');
    await waitComplete('warm');
    const warm = {
      ensureCalls,
      ready: window.BufferManager.getReadyCount(),
      playbackReady: window.BufferManager.isPlaybackReadyForStory(storyA),
    };

    const storyB = makeStory('browser-cache-story-b', 25);
    window.currentStory = storyB;
    synthDelay = 15;
    await window.BufferManager.start('Normal');
    const started = Date.now();
    while (window.BufferManager.cachedCount < 14 && Date.now() - started < 15000) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
    window.BufferManager.stop();
    const stoppedAt = window.BufferManager.cachedCount;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    const stopped = {
      stoppedAt,
      afterSettle: window.BufferManager.cachedCount,
      playbackReady: window.BufferManager.isPlaybackReadyForStory(storyB),
      active: window.BufferManager.isActive,
    };

    const makeAudio = () => new Blob([new Uint8Array(256)], { type: 'audio/wav' });
    const waitForCache = async (condition) => {
      const limit = Date.now() + 6000;
      while (!condition() && Date.now() < limit) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      if (!condition()) throw new Error('Cache transition did not complete');
    };
    const manager = window.BufferManager;
    const jobKey = 'pr_cache_job_resume_v1';
    const storyC = makeStory('browser-cache-background', 5);
    window.currentStory = storyC;
    const firstText = storyC.chapters[0].paragraphs[0];
    await storageModule.saveAudioChunk(storyC.storyKey, 0, 0, 'pocket', 'alba', makeAudio(), false, firstText);
    const hiddenRenders = [];
    window.generateChunk = async (_text, _voice, ctx) => {
      if (hidden) hiddenRenders.push(ctx.paraIdx);
      return makeAudio();
    };
    await manager.start('Permanent');
    setHidden(true);
    const checkpoint = JSON.parse(localStorage.getItem(jobKey));
    await waitForCache(() => manager.getReadyCount() >= 2);
    const cachedWhileHidden = manager.getReadyCount();
    const snapshot = localStorage.getItem(jobKey);
    manager.stop({ quiet: true });
    localStorage.setItem(jobKey, snapshot);
    setHidden(false);
    manager._resumeAttempted = false;
    window.loadStory = async () => {};
    window.isPocketDeviceConstrained = () => false;
    await manager.restorePersistedJob();
    await waitComplete('background restore');
    await storageModule.clearAudioCache(false, true);
    const promoted = !!await storageModule.getAudioChunk(storyC.storyKey, 0, 0, 'pocket', 'alba', firstText);
    const background = { cachedWhileHidden, hiddenRenders, checkpointMode: checkpoint?.mode, promoted, finished: storyC.audioCached };

    const canonicalVoice = 'alba#narrv26-backendv2-mmfp16-accel-v5-vsfixture-sent-prfixture';
    const legacyVoice = canonicalVoice.replace('-vsfixture', '-wt4-vsfixture');
    const legacyText = 'This cached paragraph should work after the worker thread count changes.';
    await storageModule.saveAudioChunk('legacy-cache-fixture', 0, 0, 'pocket', legacyVoice, makeAudio(), false, legacyText);
    const legacyRecovered = await storageModule.getAudioChunk('legacy-cache-fixture', 0, 0, 'pocket', canonicalVoice, legacyText, { pin: true });
    await storageModule.clearAudioCache(false, true);
    const legacyPinned = await storageModule.getAudioChunk('legacy-cache-fixture', 0, 0, 'pocket', canonicalVoice, legacyText);
    const wrongDecoder = await storageModule.getAudioChunk('legacy-cache-fixture', 0, 0, 'pocket', canonicalVoice.replace('mmfp16', 'mmint8'), legacyText);
    const wrongText = await storageModule.getAudioChunk('legacy-cache-fixture', 0, 0, 'pocket', canonicalVoice, 'An entirely different paragraph.');
    const legacyCache = {
      recovered: legacyRecovered?.size === 256,
      pinned: legacyPinned?.size === 256,
      wrongDecoder: Boolean(wrongDecoder),
      wrongText: Boolean(wrongText),
    };

    const title = 'Legacy title fixture';
    const stable = 'ao3:legacy-title-fixture';
    const oldText = 'The station lights came on just before dusk.';
    await storageModule.saveAudioChunk(title, 0, 0, 'pocket', canonicalVoice, makeAudio(), false, oldText);
    await storageModule.saveAudioChunk(title, 0, 1, 'pocket', canonicalVoice, makeAudio(), false);
    const conflictingTitle = await storageModule.getStoryAudioChunk('ao3:unrelated', title, 0, 0, 'pocket', canonicalVoice, 'Different text.');
    const unverifiable = await storageModule.getStoryAudioChunk(stable, title, 0, 1, 'pocket', canonicalVoice, oldText);
    const recoveredTitle = await storageModule.getStoryAudioChunk(stable, title, 0, 0, 'pocket', canonicalVoice, oldText, { pin: true });
    await storageModule.clearAudioCache(false, true);
    const stablePinned = await storageModule.getAudioChunk(stable, 0, 0, 'pocket', canonicalVoice, oldText);
    const legacyTitle = {
      conflictingTitle: Boolean(conflictingTitle),
      unverifiable: Boolean(unverifiable),
      recovered: recoveredTitle?.size === 256,
      stablePinned: stablePinned?.size === 256,
    };

    const storyD = makeStory('browser-cache-partial', 2);
    window.currentStory = storyD;
    const attempts = [];
    window.generateChunk = async (_text, _voice, ctx) => {
      const blob = makeAudio();
      if (ctx.paraIdx === 0) {
        attempts.push(ctx.cacheAttempt);
        blob.pocketBestEffort = true;
      }
      return blob;
    };
    await manager.start('Permanent');
    await waitComplete('partial');
    const partial = { done: manager.getReadyCount(), skipped: manager.skippedCount, markedComplete: storyD.audioCached === true, attempts };
    const repairs = [];
    window.generateChunk = async (_text, _voice, ctx) => {
      repairs.push(ctx.paraIdx);
      return makeAudio();
    };
    await manager.start('Permanent');
    await waitComplete('repair');
    const repairedSave = { done: manager.getReadyCount(), markedComplete: storyD.audioCached, repairs };

    return {
      cold,
      warm,
      stopped,
      background,
      partial,
      repairedSave,
      legacyCache,
      legacyTitle,
      repairedNarration: {
        text: repairedText,
        clean: repairedText.includes('The first real sentence.')
          && repairedText.includes('The second real sentence.')
          && !/archive of our own|chapter notes|chapter end notes|thanks to my beta/i.test(repairedText),
      },
      isolated: crossOriginIsolated,
    };
  });

  const handoff = {};
  for (const mode of ['join', 'retry', 'pause', 'seek', 'settings-changed']) {
    const mobile = await browser.newPage({ hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
    });
    mobile.on('pageerror', (error) => pageErrors.push(error.stack || String(error)));
    await mobile.goto(origin);
    handoff[mode] = await mobile.evaluate(async (mode) => {
      window._resolveActiveEngine = () => 'pocket';
      window.POCKET_VOICES = ['eve'];
      window.POCKET_DEFAULT_VOICE = 'eve';
      const core = await import('/assets/js/audio_core.js?v=audio-v329');
      const storage = await import('/assets/js/storage_core.js?v=storage-v85');
      const sources = new WeakMap();
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        get() { return sources.get(this) || ''; },
        set(value) { sources.set(this, value); },
      });
      HTMLMediaElement.prototype.load = () => {};
      HTMLMediaElement.prototype.play = async () => {};
      const waitFor = (promise, phase) => Promise.race([promise, new Promise((_, reject) => {
        AbortSignal.timeout(5000).addEventListener('abort', () => reject(new Error(`${mode} did not finish ${phase}`)));
      })]);
      window.userProfile = { settings: { voiceEngine: 'pocket', pocketVoice: 'eve' }, library: [] };
      const text = 'The passengers were waiting for the morning train.';
      const story = { storyKey: mode, title: 'Departure', chapters: [{ title: 'The platform', paragraphs: ['The bell rang.', text] }] };
      Object.assign(window, { currentStory: story, currentChapterIndex: 0, currentParagraphIndex: 0, isPlaying: true });
      const started = Promise.withResolvers();
      const waiting = Promise.withResolvers();
      const seeked = Promise.withResolvers();
      const release = Promise.withResolvers();
      const calls = [];
      const terminal = [];
      let cacheVoice;
      window.Diagnostics = { log(_level, message, fields) {
        if (message === 'Narration waiting for paragraph audio') waiting.resolve(fields.cacheOutcome);
        if (fields?.failureReason || message === 'Narration paragraph playback started') {
          terminal.push(fields);
          if (message === 'Narration paragraph playback started' && fields.paraIdx === 0) seeked.resolve();
        }
      } };
      window.generateChunk = async (_text, voice, request) => {
        const tag = window._prosodyCacheTagVariants('pocket')[0];
        calls.push([request.chapIdx, request.paraIdx, request.renderSource]);
        if (!request.priority) {
          started.resolve();
          await release.promise;
          if (mode === 'retry') throw new Error('TTS worker timeout');
        }
        const blob = new Blob([new Uint8Array(256)], { type: 'audio/wav' });
        blob.pocketCacheVoice = voice + tag;
        if (mode === 'join') cacheVoice = blob.pocketCacheVoice;
        return blob;
      };
      const prefetch = window._ensurePlaybackLookahead();
      await waitFor(started.promise, 'starting the lookahead');
      window.currentParagraphIndex = 1;
      if (mode === 'settings-changed') window.userProfile.settings.pocketVoiceSeed = 'changed';
      const playback = core.playCurrentParagraph();
      const outcome = await waitFor(waiting.promise, 'reaching the playback handoff');
      if (mode === 'pause') core.pausePlayback();
      if (mode === 'seek') {
        core.seekToParagraph(0, 0);
        await waitFor(seeked.promise, 'starting the seek destination');
      }
      if (mode === 'pause' || mode === 'seek' || mode === 'settings-changed') await waitFor(playback, 'waiting for playback');
      release.resolve();
      await waitFor(Promise.all([prefetch, playback]), 'settling both requests');
      const cached = cacheVoice ? Boolean(await storage.getStoryAudioChunk(mode, story.title, 0, 1, 'pocket', cacheVoice, text)) : null;
      core.pausePlayback();
      window._releaseCurrentNarrationAudio();
      return { outcome, calls, cached, terminal: terminal.map((item) => item.failureReason || item.cacheOutcome) };
    }, mode);
    await mobile.close();
  }
  assert.deepEqual(handoff.join, { outcome: 'in-flight', calls: [[0, 1, 'lookahead']], cached: true, terminal: ['in-flight'] });
  assert.deepEqual(handoff.retry, { outcome: 'in-flight', calls: [[0, 1, 'lookahead'], [0, 1, 'playback']], cached: null, terminal: ['render-timeout', 'miss'] });
  assert.deepEqual(handoff.pause, { outcome: 'in-flight', calls: [[0, 1, 'lookahead']], cached: null, terminal: [] });
  assert.deepEqual(handoff.seek, { outcome: 'in-flight', calls: [[0, 1, 'lookahead'], [0, 0, 'playback']], cached: null, terminal: ['miss'] });
  assert.deepEqual(handoff['settings-changed'], { outcome: 'miss', calls: [[0, 1, 'lookahead'], [0, 1, 'playback']], cached: null, terminal: ['miss'] });

  const passed = result.cold.ensureCalls === 1
    && result.cold.ready === 22
    && result.cold.playbackReady
    && result.warm.ensureCalls === 0
    && result.warm.ready === 22
    && result.warm.playbackReady
    && result.stopped.stoppedAt >= 14
    && result.stopped.afterSettle === result.stopped.stoppedAt
    && result.stopped.playbackReady === false
    && result.stopped.active === false
    && result.background.checkpointMode === 'Permanent'
    && result.background.cachedWhileHidden >= 2
    && result.background.hiddenRenders.includes(1)
    && result.background.promoted
    && result.background.finished === true
    && result.partial.done === 1
    && result.partial.skipped === 1
    && result.partial.markedComplete === false
    && result.partial.attempts.join(',') === '0,1,2'
    && result.repairedSave.done === 2
    && result.repairedSave.markedComplete === true
    && result.repairedSave.repairs.join(',') === '0'
    && result.legacyCache.recovered
    && result.legacyCache.pinned
    && !result.legacyCache.wrongDecoder
    && !result.legacyCache.wrongText
    && !result.legacyTitle.conflictingTitle
    && !result.legacyTitle.unverifiable
    && result.legacyTitle.recovered
    && result.legacyTitle.stablePinned
    && result.repairedNarration.clean
    && pageErrors.length === 0;

  process.stdout.write(`${JSON.stringify({ passed, ...result, handoff, pageErrors }, null, 2)}\n`);
  if (!passed) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await new Promise((done) => server.close(done));
}
