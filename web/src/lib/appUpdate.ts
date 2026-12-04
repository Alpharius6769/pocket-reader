/**
 * Moves a running app onto a new release without the reader doing anything.
 *
 * A fresh launch already gets the new release: the shell is fetched from the
 * network first and names the new bundle. An app that stays open does not. A
 * home-screen app brought back from the background is the same page it was
 * yesterday, nothing asks whether a newer one exists, and a fix reached it only
 * when the system happened to discard the page.
 *
 * So this asks (when the app is shown again, and now and then while it stays
 * visible) whether the published shell still names the bundle that is running.
 * When it does not, the page reloads at a moment that costs the reader nothing:
 * never while narration is playing, rendering or loading, and never behind a
 * paused story on a locked phone, whose lock-screen Play button a reload would
 * take away. The open story is reopened afterwards, and the tab is already kept
 * across reloads (stores/ui.ts).
 */

import type { Position } from './core/bridge';

interface ReopenStory {
  key: string;
  title: string;
  position: Position;
}

export interface UpdateHost {
  /** Narration is playing, rendering or loading, or a story is being opened. */
  busy(): boolean;
  /** A story was narrated on this page and can be resumed from the lock screen. */
  resumable(): boolean;
  /** The story open now, to reopen after the reload. */
  openStory(): ReopenStory | null;
}

export interface UpdateEnv {
  doc: Document;
  store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  now(): number;
  /** The published shell's HTML, or null when it could not be fetched. */
  fetchShell(): Promise<string | null>;
  /** Whether the service worker has stored this bundle for offline use. */
  cached(entry: string): Promise<boolean>;
  reachable(entry: string): Promise<boolean>;
  hasWorker(): boolean;
  /** Ask the browser to look for a new service worker now. */
  refreshWorker(): void;
  onWorkerChange(handler: () => void): () => void;
  reload(): void;
}

const MEMO_KEY = 'pr_v2_update';
const REOPEN_KEY = 'pr_v2_update_reopen';
export const FORCED_RELEASE_PARAM = 'pr_release';

/** Shortly after starting: the launch itself may have come from an old stored shell. */
export const FIRST_CHECK_MS = 15_000;
export const CHECK_GAP_MS = 10 * 60_000;
export const TICK_MS = 60_000;
/** Visible and untouched for this long counts as nobody using the app. */
export const IDLE_MS = 5 * 60_000;
const WORKER_WAIT_MS = 2 * 60_000;
/** A reload that did not reach the new release is not tried again for this long. */
export const RETRY_MS = 30 * 60_000;
const REOPEN_MAX_AGE_MS = 2 * 60_000;

const ENTRY = /^(?:\.\/)?app\/(index-[A-Za-z0-9_-]+\.js)$/;

/** The app bundle a shell names. Null for anything that is not this app's shell. */
export function entryScript(html: string): string | null {
  const shell = document.createElement('template');
  shell.innerHTML = html;
  return runningEntry(shell.content);
}

function forceRevision(doc: ParentNode): number {
  return Number(doc.querySelector('meta[name="pocket-reader-refresh"]')?.getAttribute('content')) || 0;
}

function runningEntry(doc: ParentNode): string | null {
  for (const script of doc.querySelectorAll('script[type="module"][src]')) {
    const found = ENTRY.exec(script.getAttribute('src') || '');
    if (found) return found[1];
  }
  return null;
}

function write(store: UpdateEnv['store'], key: string, value: unknown) {
  try { store.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

/** The story to reopen after an update reload, read once. */
export function takeReopenRequest(store?: UpdateEnv['store'], now = Date.now()): ReopenStory | null {
  try {
    store ??= sessionStorage;
    const request = JSON.parse(store.getItem(REOPEN_KEY) || 'null');
    store.removeItem(REOPEN_KEY);
    if (!request?.key || now - Number(request.at || 0) > REOPEN_MAX_AGE_MS) return null;
    const position = request.position;
    if (![position?.chapter, position?.paragraph].every((v) => Number.isInteger(v) && v >= 0)) return null;
    return { key: String(request.key), title: String(request.title || ''), position };
  } catch {
    return null;
  }
}

function browserEnv(): UpdateEnv {
  // document.baseURI can carry the fast-narration query; './' drops it.
  const shell = new URL('./', document.baseURI).href;
  return {
    doc: document,
    store: {
      getItem: (key) => sessionStorage.getItem(key),
      setItem: (key, value) => sessionStorage.setItem(key, value),
      removeItem: (key) => sessionStorage.removeItem(key),
    },
    now: () => Date.now(),
    async fetchShell() {
      const response = await fetch(shell, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
      return response.ok ? response.text() : null;
    },
    async cached(entry) {
      try { return !!(await caches.match(new URL(`app/${entry}`, shell).href)); } catch { return false; }
    },
    async reachable(entry) {
      try {
        const response = await fetch(new URL(`app/${entry}`, shell), {
          method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(15_000),
        });
        return response.ok && /javascript/i.test(response.headers.get('content-type') || '');
      } catch { return false; }
    },
    hasWorker: () => !!navigator.serviceWorker?.controller,
    refreshWorker() {
      void navigator.serviceWorker?.getRegistration().then((registration) => registration?.update()).catch(() => {});
    },
    onWorkerChange(handler) {
      navigator.serviceWorker?.addEventListener('controllerchange', handler);
      return () => navigator.serviceWorker?.removeEventListener('controllerchange', handler);
    },
    reload: () => location.reload(),
  };
}

/** Starts watching. Returns a function that stops it. */
export function watchForAppUpdate(host: UpdateHost, env: UpdateEnv = browserEnv()): () => void {
  // No built bundle on the page: a dev server, a test, or nothing to compare.
  const mine = runningEntry(env.doc);
  if (!mine) return () => {};

  let tried: { from: string; target: string; at: number } | null = null;
  try { tried = JSON.parse(env.store.getItem(MEMO_KEY) || 'null'); } catch { /* private mode */ }

  let target: string | null = null;
  let forceRefresh = false;
  const myForceRevision = forceRevision(env.doc);
  let detectedAt = 0;
  let lastCheck = 0;
  let checking = false;
  let stopped = false;
  // Nobody has touched the app since it was last shown.
  let untouched = !env.doc.hidden;
  let lastInput = env.now();
  let tick: ReturnType<typeof setInterval> | null = null;
  const offline = () => env.doc.defaultView?.navigator.onLine === false;

  async function apply() {
    if (stopped || !target) return;
    const wanted = target;
    // With a service worker, wait until it holds the new release: a reload on a
    // slow connection is answered from its stored shell, and until then that
    // is still the old one.
    if ((!forceRefresh && host.busy()) || offline()) return;
    const ready = !env.hasWorker() || await env.cached(wanted) ||
      (env.now() - detectedAt >= WORKER_WAIT_MS && await env.reachable(wanted));
    if (stopped || wanted !== target || !ready || (!forceRefresh && host.busy()) || offline()) return;
    if (tried?.from === mine && tried.target === wanted && env.now() - tried.at < RETRY_MS) return;
    if (!forceRefresh) {
      if (env.doc.activeElement?.matches('input:not([type=button]), textarea, [contenteditable=true]')) return;
      const quiet = env.doc.hidden ? !host.resumable() : untouched || env.now() - lastInput >= IDLE_MS;
      if (!quiet) return;
    }
    const story = host.openStory();
    if (story && !write(env.store, REOPEN_KEY, { ...story, at: env.now() }) && !forceRefresh) return;
    if (!write(env.store, MEMO_KEY, { from: mine, target: wanted, at: env.now() }) && !forceRefresh) return;
    stopped = true;
    env.reload();
  }

  async function check(force = false) {
    if (stopped) return;
    if (checking) return;
    if (!force && lastCheck && env.now() - lastCheck < CHECK_GAP_MS) return apply();
    checking = true;
    lastCheck = env.now();
    try {
      // Anything that is not this app's shell (a sign-in page on hotel wifi,
      // an error page) names no bundle and changes nothing.
      const shell = env.doc.createElement('template');
      shell.innerHTML = (await env.fetchShell()) ?? '';
      const found = runningEntry(shell.content);
      if (stopped) return;
      if (found !== target) detectedAt = env.now();
      target = found && found !== mine ? found : null;
      forceRefresh = !!target && forceRevision(shell.content) > myForceRevision;
      if (target) env.refreshWorker();
    } catch { /* offline: ask again later */ } finally {
      checking = false;
    }
    if (target) await apply();
  }

  const startTick = () => { if (!tick) tick = setInterval(() => void check(), TICK_MS); };
  const stopTick = () => { if (tick) { clearInterval(tick); tick = null; } };
  const onVisibility = () => {
    if (env.doc.hidden) {
      stopTick();
      void apply();
    } else {
      untouched = true;
      startTick();
      void check();
    }
  };
  const onInput = () => { untouched = false; lastInput = env.now(); };
  const onOnline = () => void check(true);

  env.doc.addEventListener('visibilitychange', onVisibility);
  env.doc.addEventListener('pointerdown', onInput, { capture: true, passive: true });
  env.doc.addEventListener('keydown', onInput, { capture: true });
  env.doc.addEventListener('scroll', onInput, { capture: true, passive: true });
  const view = env.doc.defaultView;
  view?.addEventListener('online', onOnline);
  // A new service worker taking over is a release arriving.
  const offWorker = env.onWorkerChange(() => void check(true));
  const first = setTimeout(() => void check(true), FIRST_CHECK_MS);
  if (!env.doc.hidden) startTick();

  return () => {
    stopped = true;
    clearTimeout(first);
    stopTick();
    offWorker();
    env.doc.removeEventListener('visibilitychange', onVisibility);
    env.doc.removeEventListener('pointerdown', onInput, { capture: true });
    env.doc.removeEventListener('keydown', onInput, { capture: true });
    env.doc.removeEventListener('scroll', onInput, { capture: true });
    view?.removeEventListener('online', onOnline);
  };
}
