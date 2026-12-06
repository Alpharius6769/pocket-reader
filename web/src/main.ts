import './app.css';
import './desktop.css';
import { mount, unmount } from 'svelte';
import { derived, get } from 'svelte/store';
import { initLayout, type Layout } from './lib/layout';
import { settings } from './lib/stores/settings';
import App from './App.svelte';
import { setBridge, type CoreBridge } from './lib/core';
import { MockBridge } from './lib/core/bridge.mock';
import { createRealBridge } from './lib/core/bridge.real';
import { connectStores } from './lib/stores/wire';
import { applyDeepLink } from './lib/devlinks';
import DeviceGate from './lib/components/DeviceGate.svelte';
import { keepStorage, watchInstall } from './lib/install';
import { FORCED_RELEASE_PARAM, takeReopenRequest, watchForAppUpdate } from './lib/appUpdate';
import { ui } from './lib/stores/ui';
import { isActive, player } from './lib/stores/player';
import { attempt } from './lib/actions';
import { watchSupportEvents } from './lib/supportReport';

declare global {
  interface Window {
    /** The real-core bridge registers itself here before this module runs. */
    __pocketCoreBridge?: CoreBridge;
    isPlaying?: boolean;
    _pocketActiveSynthesis?: number;
    BufferManager?: { isActive: boolean; paused: boolean };
  }
}

// Before anything is awaited: the browser offers "install" once, early, and
// an offer nobody is listening for is gone.
watchInstall();

const params = new URLSearchParams(location.search);
const sim = params.get('sim') === 'iphone';
if (sim) document.documentElement.classList.add('sim-iphone');

// The real cores by default. Sample data only for design captures and demos:
// ?mock=1, or ?sim=iphone (the screenshot tool, web/tools/capture-screens.mjs).
const useMock = params.get('mock') === '1' || sim;
// Starting can fail: on a first visit every core comes over the network, and
// one that does not arrive used to leave an empty page with no way to tell
// why. index.html paints a start screen; a failure replaces it with words and
// a way to try again.
function startFailed(error: unknown): never {
  console.error('[PocketReader] The app could not start', error);
  const host = document.getElementById('app');
  if (host) {
    host.innerHTML =
      '<div class="boot" role="alert"><p class="boot-title">Pocket Reader could not start</p>' +
      '<p class="boot-sub">Part of the app did not load. Check your connection and try again.</p>' +
      '<button class="boot-retry" type="button">Try again</button></div>';
    host.querySelector('button')?.addEventListener('click', () => location.reload());
  }
  throw error;
}

const bridge =
  window.__pocketCoreBridge ??
  (useMock
    ? new MockBridge({
        onboarded: params.get('onboarded') !== '0',
        empty: params.get('empty') === '1',
        engineReady: params.get('cold') !== '1',
      })
    : await createRealBridge().catch(startFailed));
setBridge(bridge);
// Published so browser smoke tests and diagnostics can drive the same bridge.
window.__pocketCoreBridge = bridge;
watchSupportEvents(bridge);

const support = await bridge.deviceSupport().catch(() => null);
await connectStores(bridge).catch(startFailed);

// Phone or desktop layout, settled before the first paint so the app never
// draws one and then jumps to the other. The iPhone simulator is always phone;
// ?layout=desktop|phone skips detection for design review.
const layoutParam = params.get('layout');
initLayout({
  forcePhone: sim,
  override: layoutParam === 'desktop' || layoutParam === 'phone' ? (layoutParam as Layout) : null,
  preference: derived(settings, ($s) => $s?.layout ?? 'auto'),
});

void attempt(() => applyDeepLink(location.hash, params), 'Could not open this link. You can still use Pocket Reader.');

if (import.meta.env.PROD && !useMock) {
  let reopen = takeReopenRequest();
  if (params.has(FORCED_RELEASE_PARAM)) {
    const clean = new URL(location.href);
    clean.searchParams.delete(FORCED_RELEASE_PARAM);
    history.replaceState(history.state, '', clean.href);
    if (!reopen && !bridge.getCurrentStory() && get(ui).tab === 'player') {
      const entries = await bridge.library.list().catch(() => []);
      const last = entries.filter((entry) => entry.lastOpenedAt)
        .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))[0];
      if (last) reopen = { key: last.story.key, title: last.story.title, position: last.position };
    }
  }
  if (reopen && !bridge.getPendingStory()) {
    await attempt(() => bridge.loadStory({ kind: 'key', key: reopen.key }, {
      title: reopen.title, position: reopen.position, autoplay: false,
    }));
  }
}

// The downloaded voices are hundreds of megabytes. Ask the browser not to
// clear them when the device runs short of space (granted without a prompt to
// installed apps and sites that are used; a no-op elsewhere).
if (!useMock) void keepStorage();

// The start screen from index.html is plain markup inside #app; mount() appends.
const target = document.getElementById('app')!;
if (support && support.status !== 'supported') {
  target.replaceChildren();
  await new Promise<void>((resolve) => {
    const gate = mount(DeviceGate, { target, props: { support, onsupported: () => { void unmount(gate).then(resolve); } } });
  });
}
target.replaceChildren();
mount(App, { target, props: { sim } });

if (import.meta.env.PROD && !useMock) {
  watchForAppUpdate({
    busy() {
      const state = get(player);
      const cache = window.BufferManager;
      return !!(window.isPlaying || get(isActive) || state.pending || state.runway.preparing ||
        state.engineState.status === 'loading' || window._pocketActiveSynthesis ||
        (cache?.isActive && !cache.paused));
    },
    resumable() {
      return !!get(player).story && (get(player).state === 'paused' || navigator.mediaSession?.playbackState === 'paused');
    },
    openStory() {
      const { story } = get(player);
      return story ? { key: story.key, title: story.title, position: bridge.getPlayback().position } : null;
    },
  });
}
