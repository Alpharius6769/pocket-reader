// Mobile optimization pass, 2026-08-28. Each guard pins a cost that only shows
// up on a phone: node counts, retained closures, compositor layers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

test('the library grid is bounded and its page tracks the result set', async () => {
  const lib = await read('public/assets/js/library_manager.js');
  assert.match(lib, /const LIBRARY_PAGE_SIZE = 24;/);
  assert.match(lib, /const visible = library\.slice\(0, _libraryRenderLimit\);/);
  assert.doesNotMatch(lib, /\n  library\.forEach\(\(story\) => \{\s*\n\s*html \+= _buildStoryCardHtml/);
  assert.match(lib, /window\.showMoreLibraryStories/);

  // The page must reset when the RESULT SET changes, derived rather than
  // hooked — hooking every filter and keystroke would eventually miss one, and
  // the symptom is an expanded page applied to a different set of stories.
  assert.match(lib, /const filterSignature = `\$\{filter\}\|\$\{searchQuery\}\|\$\{collectionId\}\|\$\{library\.length\}`/);
  assert.match(lib, /_libraryRenderLimit = LIBRARY_PAGE_SIZE;/);
});

test('the isolation handoff can restore a story the library resolves', async () => {
  const bm = await read('public/assets/js/buffer_manager.js');
  const api = await read('public/assets/js/api_core.js');
  const fn = bm.slice(bm.indexOf('function _isLoadableHandoffRef'), bm.indexOf('function _requestFastNarrationReload'));

  // The restore prefers `storyEntry?.storyKey` precisely BECAUSE the library
  // hydrated and the entry was found, so the better hydration worked, the more
  // certainly loadRef was a bare stable key — which the URL-only check rejected.
  assert.match(bm, /const loadRef = storyEntry\?\.storyKey \|\| storyEntry\?\.url/,
    'the restore still prefers the stable key, so the check must accept one');
  assert.match(fn, /window\.findLibraryStoryByRef\?\.\(value\)/,
    'a library reference must count as loadable');
  assert.match(fn, /if \(!value\) return false;/,
    'an empty ref must stay unloadable — _continueCaching passes undefined');

  // Justified only because loadStory really does resolve a bare key itself.
  assert.match(api, /story\.storyKey === url/);
  assert.match(api, /window\.getStoryStableKey\?\.\(story\) === url/);
});
