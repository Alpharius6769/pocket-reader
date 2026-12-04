// Guards for the curated-story retirement, first-run modal, cache manager,
// diagnostics clarity, and the feedback link.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p) => readFile(p, 'utf8');

test('the bundled curated stories are gone, and purged from existing libraries', async () => {
  // Retired 2026-11-26 at the owner's request: no seeding, no curated shelf,
  // no Curated Author achievement, no fetch path.
  const source = await read('public/assets/js/library_manager.js');
  assert.doesNotMatch(source, /seedCuratedLibrary|isCuratedStory|curated_author|curatedAuthor|filter === 'curated'/);
  // Copies already in a library are dropped on load with their stored chapters,
  // by the sanitize pass loadLocalData runs with purgeStorage.
  const sanitize = source.slice(source.indexOf('function sanitizeProfileLibrary('), source.indexOf('window.sanitizeProfileLibrary ='));
  assert.match(sanitize, /const retired = isRetiredCuratedStory\(story\);/);
  assert.match(sanitize, /if \(retired \|\| isWithdrawnLibraryStory\(story\)\)/);
  // Not tombstoned: adding the same work from AO3 later must still work.
  assert.match(sanitize, /if \(!retired\) _markDeletedStory\(target, story\);/);
  const retiredFn = source.slice(source.indexOf('function isRetiredCuratedStory('), source.indexOf('window.isRetiredCuratedStory'));
  assert.match(retiredFn, /story\.source === 'curated'/);
  assert.match(retiredFn, /startsWith\('\/api\/library\/curated\/'\)/);
  // First Edition and Unread now simply count the whole library.
  assert.match(source, /stats\.firstStory = ownLibrary\.length > 0/);
  const api = await read('public/assets/js/api_core.js');
  assert.doesNotMatch(api, /startsWith\('\/api\/library\/curated\/'\)/);
  assert.doesNotMatch(api, /CURATED_FETCH_FAILED/);
});

test('cache manager pin and delete scan one story, not the whole store', async () => {
  // Both used to walk every chunk of every story and filter in JS, which is
  // what made the cache manager crawl once a few stories were fully cached.
  const source = await read('public/assets/js/storage_core.js');
  assert.match(source, /function _storyChunkRange/);
  assert.match(source, /openCursor\(_storyChunkRange\(storyTitle\)\)/);
  const rangeUses = [...source.matchAll(/openCursor\(_storyChunkRange\(/g)].length;
  assert.equal(rangeUses, 2, 'both pin and delete should use the narrowed range');
  // The exact check must survive: one ref can be a prefix of another.
  assert.match(source, /cursor\.value\?\.storyRef === storyTitle/);
});

test('the storage dialog paints before it starts aggregating', async () => {
  const source = await read('public/assets/js/storage_core.js');
  assert.match(source, /requestAnimationFrame[\s\S]{0,80}const rows = await getOfflineStoryUsage/);
});

test('diagnostics explains a network failure instead of just "Failed to fetch"', async () => {
  const source = await read('public/assets/js/diagnostics.js');
  assert.match(source, /const describeError/);
  assert.match(source, /navigator\.onLine === false/);
  assert.match(source, /log\('FAIL', label, 'FAIL', describeError\(e\)\)/);
  // Defined before timedTest uses it, or non-network failures hit a TDZ.
  assert.ok(source.indexOf('const describeError') < source.indexOf('const timedTest'),
    'describeError must be initialised before timedTest references it');
});

// The stored profile has to be read back at boot, and nothing did.
//
// loadLocalData() had NO callers anywhere in the repo. Its only caller had been
// FrontEnd_code.py in the Anvil host, and when the frontend was restructured
// into public/ and Anvil was dropped, the module came across and the boot call
// did not. Measured in a browser: a guest wrote displayName, library and
// settings to pocketReaderData correctly, and after a reload window.userProfile
// was the empty default while the good copy sat unread in localStorage.
test('the stored profile is read back at boot', async () => {
  const source = await read('public/assets/js/library_manager.js');

  // A caller that is not the definition or the window assignment.
  const callers = [...source.matchAll(/(^|[^.\w])loadLocalData\(\)/gm)]
    .filter((m) => !source.slice(Math.max(0, m.index - 40), m.index).includes('function'));
  assert.ok(callers.length > 0, 'loadLocalData() must actually be invoked somewhere');
  assert.match(source, /async function _hydrateLocalProfile\(\)/);
  assert.match(source, /window\.__pocketProfileHydration = /,
    'hydration must be kicked off by this module, not by a user action');
  // It must wait for DOMContentLoaded, though: loadLocalData refreshes the UI
  // through initSettingsUI / applySettings / updateDisplayName, all of which
  // live in settings_manager.js, which index.html loads AFTER this module.
  // Running at module-evaluation time made every one of those typeof guards
  // false, so the profile hydrated but the reader's name still read
  // "Guest Reader". Safe to wait because _flushLocalData refuses to write
  // until the latch releases.
  assert.match(source, /domContentLoadedEventStart > 0[\s\S]{0,240}addEventListener\('DOMContentLoaded'/,
    'hydration must wait for the later modules to define their globals');
});

test('a save cannot run before the stored profile has been read back', async () => {
  const source = await read('public/assets/js/library_manager.js');

  // _flushLocalData serialises whatever is in memory. Before hydration that is
  // the empty default, so an early save is not a save, it is a deletion -- the
  // library was destroyed a moment after being made invisible.
  const flush = source.slice(
    source.indexOf('function _flushLocalData(options = {}) {'),
    source.indexOf('function _flushLocalData(options = {}) {') + 400,
  );
  assert.match(flush, /if \(!_profileHydrated\) \{\s*\n\s*_saveDeferredDuringHydration = true;\s*\n\s*return;/,
    'a save before hydration must be deferred, never written');

  // The latch has to release even when hydration throws, or one bad read would
  // block every future write for the life of the page.
  const hydrate = source.slice(
    source.indexOf('async function _hydrateLocalProfile()'),
    source.indexOf('window.__pocketProfileHydration'),
  );
  assert.match(hydrate, /finally \{[\s\S]{0,80}_profileHydrated = true;/,
    'the latch must release in a finally, not only on success');
  assert.match(hydrate, /_saveDeferredDuringHydration[\s\S]{0,120}saveLocalData\(\{ immediate: true \}\)/,
    'a deferred save must be flushed once hydration settles, not dropped');
  // The first renderLibrary() has already run against the empty default.
  assert.match(hydrate, /window\.renderLibrary\?\.\(true\)/,
    'the shelf must repaint, or restored stories stay invisible');
});

test('the boot chain that hangs off the profile read is still intact', async () => {
  const source = await read('public/assets/js/library_manager.js');
  const body = source.slice(
    source.indexOf('export async function loadLocalData()'),
    source.indexOf('window.loadLocalData = loadLocalData;'),
  );
  assert.ok(body.length > 500, 'loadLocalData body must be locatable');
  // These all live INSIDE loadLocalData, so the missing call disabled every one
  // of them for everyone, not just local persistence.
  assert.ok(!body.includes('checkCloudSyncOnStartup'), 'cloud sync was retired');
  for (const step of ['sanitizeProfileLibrary(window.userProfile, { purgeStorage: true })', '_loadUserAvatar', 'migrateNarrationEngine(savedEngine)']) {
    assert.ok(body.includes(step), `${step} must still run as part of the profile read`);
  }
});

test('profile hydration keeps explicit choices and migrates retired narration safely', async () => {
  const source = await read('public/assets/js/library_manager.js');
  const block = source.slice(source.indexOf('    const savedEngine ='), source.indexOf('    // ── Settings UI & display'));
  const { migrateNarrationEngine, NARRATION_ENGINE_OVERRIDE_KEY } = await import('../public/assets/js/pocket_backend_policy.js');
  const hydrate = new Function('window', 'localStorage', 'saveLocalData', 'migrateNarrationEngine', 'NARRATION_ENGINE_OVERRIDE_KEY', block);
  const run = (savedEngine, override) => {
    const window = { userProfile: { settings: { voiceEngine: savedEngine }, library: [{ progressChapter: 3, progressParagraph: 12, isCached: true, audioCached: true }] } };
    let saves = 0;
    const storage = new Map([[NARRATION_ENGINE_OVERRIDE_KEY, override]]);
    hydrate(window, { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) }, () => saves++, migrateNarrationEngine, NARRATION_ENGINE_OVERRIDE_KEY);
    return { profile: window.userProfile, override: storage.get(NARRATION_ENGINE_OVERRIDE_KEY), saves };
  };

  assert.equal(run('webspeech').profile.settings.voiceEngine, 'webspeech');
  assert.equal(run('webspeech').saves, 0);
  assert.equal(run(undefined).profile.settings.voiceEngine, 'pocket');
  const migrated = run('pocket', 'kokoro');
  assert.equal(migrated.profile.settings.voiceEngine, 'webspeech');
  assert.equal(migrated.override, 'webspeech');
  assert.deepEqual(migrated.profile.library[0], { progressChapter: 3, progressParagraph: 12, isCached: false, audioCached: false });
  assert.equal(migrated.saves, 1);
});
