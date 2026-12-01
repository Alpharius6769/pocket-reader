import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';

const root = await mkdtemp(join(tmpdir(), 'reader-update-smoke-'));
const site = join(root, 'pocket-reader');
const port = process.env.DECK_PORT || '4790';
const url = `http://127.0.0.1:${port}/pocket-reader/?tts_fast=1`;
const isWebKit = process.env.DECK_BROWSER === 'webkit';
const engine = isWebKit ? webkit : chromium;
const paragraphs = ['A bell rang on the platform.', 'The doors closed.', 'The train left at dawn.'];
const title = 'Update smoke story';
const shell = await readFile('dist/index.html', 'utf8');
const entry = shell.match(/app\/(index-[\w-]+\.js)/)[1];
const next = 'index-update-smoke.js';
let browser;
let server;
try {
  await cp(process.env.UPDATE_LEGACY_DIST || 'dist', site, { recursive: true });
  server = spawn(process.execPath, ['tools/serve_public.mjs', port, '--root', root], { stdio: ['ignore', 'pipe', 'inherit'] });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw Error('Server exited'); })]);
  browser = await engine.launch();
  const ctx = await browser.newContext({ serviceWorkers: isWebKit ? 'block' : 'allow' });
  ctx.setDefaultTimeout(20_000);
  let offline = false;
  await ctx.route('**/*', async (route) => {
    const request = route.request();
    const address = new URL(request.url());
    if (address.origin === new URL(url).origin) return route.continue();
    if (offline) return route.abort('internetdisconnected');
    const headers = {
      'access-control-allow-origin': new URL(url).origin, 'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'POST, GET, OPTIONS',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] || 'content-type',
      'cross-origin-resource-policy': 'cross-origin',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    return route.fulfill({ headers, json: address.pathname.endsWith('/api/upload')
      ? { title, author: 'Reader', chapters: [{ title: 'Departure', paragraphs }] } : {} });
  });
  let audioURL;
  async function launch() {
    const page = await ctx.newPage();
    audioURL = undefined;
    page.on('response', (r) => {
      if (r.url().includes('/audio_core.js?') && r.ok()) audioURL = r.url();
    });
    await page.goto(url);
    await page.waitForFunction(() => window.__pocketCoreBridge?.kind === 'real');
    if (!isWebKit) await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await page.getByRole('navigation', { name: 'Main' }).waitFor();
    return page;
  }
  let page = await launch();
  await page.getByRole('dialog').getByRole('button', { name: /^Listen/ }).click();
  const key = await page.evaluate(async ({ title, paragraphs }) =>
    (await window.__pocketCoreBridge.importFile(new File([paragraphs.join('\n\n')], title + '.txt'))).key,
  { title, paragraphs });
  if (process.env.UPDATE_LEGACY_DIST) {
    const legacyEntry = await page.locator('script[type=module][src]').getAttribute('src');
    assert.ok(!legacyEntry.endsWith(entry));
    await page.close();
    await cp('dist', site, { recursive: true });
    page = await launch();
    assert.ok((await page.locator('script[type=module][src]').getAttribute('src')).endsWith(entry));
  }
  const audio = JSON.parse(await readFile('tools/module_version_manifest.json', 'utf8'))['audio_core.js'];
  await page.evaluate(() => window.ensureNarrationRuntime().then(() => true));
  assert.equal(new URL(audioURL).searchParams.get('v'), audio.version);
  if (!isWebKit) await page.evaluate(async () => {
    for (const name of ['pocket-onnx-models-v1', 'sibling-site']) {
      await (await caches.open(name)).put('./sentinel', new Response('preserved'));
    }
  });
  await page.evaluate(async (key) => {
    const bridge = window.__pocketCoreBridge;
    await bridge.loadStory({ kind: 'key', key });
    await bridge.seekToParagraph(2);
    await bridge.saveBookmark('Dawn');
    window.isPlaying = true;
  }, key);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /Library/ }).click();
  await copyFile(join(site, 'app', entry), join(site, 'app', next));
  const worker = await readFile(join(site, 'sw.js'), 'utf8');
  await writeFile(join(site, 'index.html'), shell.replace(entry, next));
  await writeFile(join(site, 'sw.js'), worker.replace(entry, next).replace(/(var CACHE_NAME = '[^']+)/, '$1-smoke'));
  const checked = page.waitForResponse((response) => response.url() === new URL('./', url).href &&
    response.request().resourceType() === 'fetch');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await checked;
  if (!isWebKit) await page.waitForFunction(async (next) =>
    !!(await caches.match(new URL('app/' + next, document.baseURI))), next);
  assert.ok((await page.locator('script[type=module][src]').getAttribute('src')).endsWith(entry));
  const navigation = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame());
  await page.evaluate(() => {
    window.isPlaying = false;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await navigation;
  await page.waitForFunction((key) => window.__pocketCoreBridge?.getCurrentStory()?.key === key &&
    window.__pocketCoreBridge.getPlayback().position.paragraph === 2, key);
  assert.ok((await page.locator('script[type=module][src]').getAttribute('src')).endsWith(next));
  assert.equal(page.url(), url);
  assert.equal(await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /Library/ }).getAttribute('aria-current'), 'page');
  assert.equal(await page.evaluate(async (key) =>
    (await window.__pocketCoreBridge.library.list()).find((e) => e.story.key === key)?.bookmarks.length, key), 1);
  if (!isWebKit) {
    assert.deepEqual(await page.evaluate(async () => Promise.all(['pocket-onnx-models-v1', 'sibling-site'].map(async (name) =>
      (await (await caches.open(name)).match('./sentinel'))?.text()))), ['preserved', 'preserved']);
    offline = true;
    const closed = once(server, 'exit');
    server.kill();
    await closed;
    await page.close();
    const reopened = await ctx.newPage();
    const response = await reopened.goto(url, { waitUntil: 'commit' });
    assert.ok(response?.fromServiceWorker(), 'offline shell served by the service worker');
    await reopened.waitForFunction(() => window.__pocketCoreBridge?.kind === 'real');
    assert.ok((await reopened.locator('script[type=module][src]').getAttribute('src')).endsWith(next));
    const saved = await reopened.evaluate(async (key) =>
      (await window.__pocketCoreBridge.loadStory({ kind: 'key', key })).chapters[0].paragraphs, key);
    assert.deepEqual(saved, paragraphs);
  }
  console.log(`Update smoke passed in ${engine.name()}: deferred during playback, automatic upgrade, position and bookmark preserved.`);
} finally {
  await browser?.close();
  server?.kill();
  await rm(root, { recursive: true, force: true });
}
