import type { CoreBridge } from './core/bridge';

const RECORDING_KEY = 'pr_support_recording_v1';
const EVENTS_KEY = 'pr_support_events_v1';
const MAX_EVENTS = 200;
const MAX_LOGS = 250;
const MAX_CAPTURE_AGE = 7 * 24 * 60 * 60 * 1000;

type Metric = number | boolean | string | null;
type Fields = Record<string, Metric>;
type Snapshot = Record<string, unknown>;
type SupportEvent = { at: number; event: string; fields?: Fields };

const numericFields = [
  'status', 'elapsedMs', 'durationMs', 'totalMs', 'synthMs', 'inferenceMs', 'realTimeFactor',
  'audioDurationSec', 'wasmThreads', 'wasmThreadCount', 'cacheWorkerCount', 'chars', 'frames',
  'cached', 'total', 'ready', 'target', 'skipped', 'bytes', 'loadedBytes', 'totalBytes',
  'timeoutMs', 'baselineRtf', 'recentRtf', 'ratio', 'restMs', 'attempt', 'recoveryCount',
  'memoryHeadroomMb', 'deviceMemoryGb', 'hardwareConcurrency', 'cores', 'chapIdx', 'paraIdx',
  'firstSegmentMs', 'indexedDbWriteMs', 'loadedCount', 'paragraphCount',
] as const;
const safeNames: Record<string, readonly string[]> = {
  engine: ['pocket', 'webspeech'],
  backend: ['webgpu', 'wasm', 'wasm-threaded', 'cpu'],
  state: ['idle', 'loading', 'ready', 'failed', 'paused', 'playing', 'buffering', 'ended'],
  stage: ['download', 'compile', 'warmup', 'first-paragraph'],
  precision: ['fp16', 'fp32', 'int8', 'q8'],
  mimiPrecision: ['fp16', 'int8'],
  mode: ['Normal', 'Permanent'],
  renderSource: ['lookahead', 'playback', 'startup', 'offline-save'],
  cacheOutcome: ['staged', 'hit', 'in-flight', 'miss'],
  failureReason: [
    'render-error', 'render-timeout', 'render-preempted', 'render-empty', 'quality-rejected',
    'engine-unavailable', 'cache-write-failed', 'media-error', 'play-refused',
  ],
};

function object(value: unknown): Snapshot {
  return value && typeof value === 'object' ? value as Snapshot : {};
}

function pickMetrics(value: unknown): Fields {
  const data = object(value);
  const fields: Fields = {};
  for (const key of numericFields) {
    const metric = data[key];
    if (typeof metric === 'number' && Number.isFinite(metric)) fields[key] = metric;
  }
  for (const [key, allowed] of Object.entries(safeNames)) {
    const entry = data[key];
    if (typeof entry === 'string' && allowed.includes(entry)) fields[key] = entry;
  }
  for (const key of ['active', 'paused', 'recovered', 'isolated', 'hasSAB', 'wasmSimd', 'webGPU', 'graphCapture']) {
    if (typeof data[key] === 'boolean') fields[key] = data[key];
  }
  return fields;
}

function stored<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; }
}

function put(key: string, value: unknown): boolean {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

function events(): SupportEvent[] {
  const saved = stored<SupportEvent[]>(EVENTS_KEY, []);
  if (!Array.isArray(saved)) return [];
  const cutoff = Date.now() - MAX_CAPTURE_AGE;
  const recent = saved.filter((item) => item && item.at >= cutoff).slice(-MAX_EVENTS);
  if (recent.length !== saved.length) put(EVENTS_KEY, recent);
  return recent;
}

export function supportRecordingEnabled(): boolean {
  return stored<boolean>(RECORDING_KEY, false) === true;
}

export function clearSupportRecording(): void {
  try { localStorage.removeItem(EVENTS_KEY); } catch { /* storage unavailable */ }
}

export function watchSupportEvents(bridge: CoreBridge) {
  let enabled = supportRecordingEnabled();
  let recent = events();
  let dirty = false;
  let lastCache = '';
  let lastRunway = '';
  let lastBuffer = '';
  let lastEngine = '';
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    if (flushTimer !== undefined) clearTimeout(flushTimer);
    flushTimer = undefined;
    if (dirty) put(EVENTS_KEY, recent);
    dirty = false;
  }

  function record(event: string, fields?: Fields) {
    if (!enabled) return;
    recent.push({ at: Date.now(), event, fields });
    if (recent.length > MAX_EVENTS) recent.shift();
    if (flushTimer === undefined) flushTimer = setTimeout(flush, 1200);
    dirty = true;
  }

  function updatePreference() {
    enabled = supportRecordingEnabled();
    recent = enabled ? events() : [];
    lastBuffer = '';
    if (enabled) record('recording-enabled');
  }

  bridge.on('playstate', (e) => record('playback', { state: e.state }));
  bridge.on('engine', (e) => {
    const key = [e.engine, e.status, e.stage, e.backend].join('|');
    if (key === lastEngine) return;
    lastEngine = key;
    record('engine', { ...pickMetrics(e), status: e.status });
  });
  bridge.on('runway', (r) => {
    const key = [r.ready, r.target, r.preparing, r.ok, Boolean(r.error)].join('|');
    if (key === lastRunway) return;
    lastRunway = key;
    record('runway', { ready: r.ready, target: r.target, preparing: r.preparing, ok: r.ok, error: Boolean(r.error) });
  });
  bridge.on('buffer', (e) => {
    if (!enabled) return;
    const { position, storyKey } = bridge.getPlayback();
    if (storyKey !== e.storyKey) return;
    const { chapter, paragraph } = position;
    const key = JSON.stringify([storyKey, chapter, paragraph, e.ready, e.target]);
    if (key === lastBuffer) return;
    lastBuffer = key;
    record('buffer-ahead', { chapIdx: chapter, paraIdx: paragraph, ready: e.ready, target: e.target });
  });
  bridge.on('caching-progress', (e) => {
    const step = e.total ? Math.floor(e.done * 10 / e.total) * 10 : 0;
    const key = [e.state, step].join('|');
    if (key === lastCache) return;
    lastCache = key;
    record('offline-save', { state: e.state, done: e.done, total: e.total });
  });
  bridge.on('notice', (notice) => {
    if (notice.level === 'warning' || notice.level === 'error') record('notice', { level: notice.level });
  });
  bridge.on('pending-story', (story) => record('opening-story', { active: Boolean(story) }));
  bridge.on('story-loaded', ({ story }) => record('story-opened', { source: story.source, chapters: story.chapters.length }));
  bridge.on('story-closed', () => record('story-closed'));
  bridge.on('settings', (s) => record('settings', { engine: s.engine, speed: s.speed, expressive: s.expressive }));
  bridge.on('sleep', (s) => record('sleep-timer', { kind: s.kind }));

  document.addEventListener('visibilitychange', () => {
    record('visibility', { hidden: document.hidden });
    if (document.hidden) flush();
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('online', () => record('network', { online: true }));
  window.addEventListener('offline', () => record('network', { online: false }));
  window.addEventListener('error', () => record('page-error'));
  window.addEventListener('unhandledrejection', () => record('unhandled-rejection'));
  navigator.serviceWorker?.addEventListener('controllerchange', () => record('service-worker-changed'));
  window.addEventListener('pr:support-recording', updatePreference);
  window.addEventListener('pr:support-recording-clear', () => {
    dirty = false;
    recent = [];
    lastBuffer = '';
    flush();
    clearSupportRecording();
  });
  window.addEventListener('pr:support-recording-flush', flush);
  if (enabled) record('app-opened');
}

export function setSupportRecording(enabled: boolean): boolean {
  window.dispatchEvent(new Event('pr:support-recording-flush'));
  if (!put(RECORDING_KEY, enabled)) return false;
  window.dispatchEvent(new Event('pr:support-recording'));
  return true;
}

export function eraseSupportRecording(): void {
  clearSupportRecording();
  window.dispatchEvent(new Event('pr:support-recording-clear'));
}

export function scrubLogMessage(message: string): string {
  return String(message)
    .replace(/\bdata:[^\s"'<>]+/gi, '[data]')
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\b(?:bearer|basic)\s+[A-Z0-9+/_.=-]+/gi, '[credential]')
    .replace(/["']?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|cookie|authorization|user[_-]?id)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi, '[credential]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/\b[A-Z]:\\(?:[^\\\n<>:"|?*]+\\)+[^\s"'<>]+/gi, '[local path]')
    .slice(0, 600);
}

function logCategory(message: string): string {
  if (/uncaught|unhandled|exception/i.test(message)) return 'runtime-error';
  if (/cache|indexeddb|quota|storage/i.test(message)) return 'storage';
  if (/fetch|network|timeout|download|connection|HTTP/i.test(message)) return 'network';
  if (/lock|background|stalled|visibility/i.test(message)) return 'background-playback';
  if (/render|synth|speaker|voice|worker|engine|gpu|wasm/i.test(message)) return 'narration';
  if (/import|catalog|scrape|story/i.test(message)) return 'story-loading';
  return 'app';
}

export function reportLog(raw: readonly unknown[], includeMessages: boolean) {
  return raw.slice(-MAX_LOGS).filter((entry) => entry && typeof entry === 'object').map((value) => {
    const entry = object(value);
    const message = typeof entry.message === 'string' ? entry.message : '';
    return {
      at: typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : null,
      level: ['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(String(entry.level)) ? entry.level : 'INFO',
      category: logCategory(message),
      metrics: pickMetrics(entry.details ?? entry.data),
      ...(includeMessages ? { message: scrubLogMessage(message) } : {}),
    };
  });
}

function resourceSummary() {
  const groups: Record<string, { count: number; failed: number; totalMs: number; slowestMs: number; transferBytes: number }> = {};
  for (const entry of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
    const url = new URL(entry.name, location.origin);
    const pathname = url.pathname;
    const category = pathname.includes('/models/') ? 'voice-assets'
      : pathname.includes('/catalog-api/') || pathname.includes('/hmofa-story-index/') ? 'catalog'
        : pathname.includes('/api/') ? 'story-api'
          : url.origin === location.origin ? 'app-assets' : 'external';
    const group = groups[category] ??= { count: 0, failed: 0, totalMs: 0, slowestMs: 0, transferBytes: 0 };
    const ms = Math.round(entry.duration);
    group.count++;
    group.failed += entry.responseStatus >= 400 ? 1 : 0;
    group.totalMs += ms;
    group.slowestMs = Math.max(group.slowestMs, ms);
    group.transferBytes += entry.transferSize || 0;
  }
  return groups;
}

async function snapshotStorage() {
  const [usage, persistent, workerCacheNames] = await Promise.all([
    navigator.storage?.estimate?.().catch(() => null) ?? null,
    navigator.storage?.persisted?.().catch(() => null) ?? null,
    globalThis.caches?.keys().then((names) => names.filter((name) => /^pocket-reader-core-v\d+(?:-[a-z0-9]+)*$/i.test(name))).catch(() => []) ?? [],
  ]);
  return { usageBytes: usage?.usage ?? null, quotaBytes: usage?.quota ?? null, persistent, workerCacheNames };
}

export async function createSupportReport(bridge: CoreBridge, includeMessages = false) {
  window.dispatchEvent(new Event('pr:support-recording-flush'));
  const detail = await bridge.getDiagnostics();
  const go = window as unknown as {
    Diagnostics?: { buffer?: unknown[] };
    _pocketLoadTelemetry?: unknown;
    getPocketTtsRuntimeConfig?: () => unknown;
    getNarrationEngineDecision?: () => { engine: string; automatic: boolean };
    getNarrationAhead?: () => { paragraphs: number; target: number };
  };
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    standalone?: boolean;
    connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean };
  };
  const position = bridge.getPlayback();
  const story = bridge.getCurrentStory();
  const ahead = story ? go.getNarrationAhead?.() : undefined;
  const engine = detail.engine;
  const [storage, settings, library] = await Promise.all([
    snapshotStorage(),
    bridge.getSettings(),
    bridge.library.list().catch(() => []),
  ]);
  const decision = go.getNarrationEngineDecision?.();
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    app: {
      version: detail.appVersion,
      build: document.querySelector('script[type=module][src*="/index-"]')?.getAttribute('src')?.split('/').pop() ?? null,
      serviceWorker: detail.serviceWorker,
      controlled: Boolean(navigator.serviceWorker?.controller),
      installMode: matchMedia('(display-mode: standalone)').matches || nav.standalone === true ? 'installed' : 'browser',
      navigation: navigation && { type: navigation.type, responseMs: Math.round(navigation.responseEnd), domInteractiveMs: Math.round(navigation.domInteractive) },
      crossOriginIsolated,
    },
    device: {
      browser: detail.device,
      approximateRamGb: typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 ? nav.deviceMemory : null,
      measuredHeadroomMb: detail.memoryHeadroomMb ?? null,
      logicalCores: navigator.hardwareConcurrency,
      screen: { width: screen.width, height: screen.height, pixelRatio: devicePixelRatio },
      deviceVoiceAvailable: typeof window.speechSynthesis?.speak === 'function',
    },
    network: {
      online: navigator.onLine,
      estimatedType: nav.connection?.effectiveType,
      estimatedDownlinkMbps: nav.connection?.downlink,
      estimatedRttMs: nav.connection?.rtt,
      dataSaver: nav.connection?.saveData,
      resources: resourceSummary(),
    },
    storage: {
      ...storage,
      savedStories: library.length,
      fullySavedAudio: library.filter((entry) => entry.cache.state === 'complete').length,
    },
    narration: {
      selectedEngine: settings.engine,
      activeEngine: engine.engine,
      automatic: decision?.automatic,
      model: detail.coreVersion,
      status: engine.status,
      backend: engine.backend,
      stage: engine.stage,
      threads: detail.threads,
      speed: settings.speed,
      expressive: settings.expressive,
      load: pickMetrics(go._pocketLoadTelemetry),
      runtime: pickMetrics(go.getPocketTtsRuntimeConfig?.()),
      playback: position.state,
      position: story ? position.position : null,
      bufferAhead: ahead ? { ready: ahead.paragraphs, target: ahead.target } : undefined,
      storySource: story?.source,
      chapterCount: story?.chapters.length,
      sleepTimer: position.sleep.kind,
      lockSessions: detail.lockSessions.slice(-20).map((session) => ({
        hiddenAt: session.hiddenAt, shownAt: session.shownAt, ended: session.ended, engine: session.engine,
        played: session.played, staged: session.staged, fromStorage: session.fromStorage, synthesized: session.synthesized,
        rendered: session.rendered, recovered: session.recovered, gateHeld: session.gateHeld,
        autoStarted: session.autoStarted, playRefused: session.playRefused, stillPlaying: session.stillPlaying,
      })),
    },
    recordingEnabled: supportRecordingEnabled(),
    recentEvents: events(),
    recentCoreLog: reportLog(Array.isArray(go.Diagnostics?.buffer) ? go.Diagnostics.buffer : [], includeMessages),
  };
}
