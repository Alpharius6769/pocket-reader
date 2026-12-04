import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECK_GAP_MS, FIRST_CHECK_MS, IDLE_MS, RETRY_MS, TICK_MS,
  entryScript, takeReopenRequest, watchForAppUpdate, type UpdateEnv,
} from './appUpdate';

const shell = (name: string) => `<script type="module" src="./app/index-${name}.js"></script>`;
const story = { key: 'local-story', title: 'Story', position: { chapter: 2, paragraph: 3 } };
let stop: (() => void) | undefined;

function start() {
  const env = {
    doc: document, store: sessionStorage, now: Date.now,
    fetchShell: vi.fn(async () => shell('B')), cached: vi.fn(async () => true),
    reachable: vi.fn(async () => true), hasWorker: () => true,
    refreshWorker: vi.fn(), onWorkerChange: () => () => {}, reload: vi.fn(),
  } satisfies UpdateEnv;
  const host = { busy: vi.fn(() => false), resumable: vi.fn(() => false), openStory: () => story };
  stop = watchForAppUpdate(host, env);
  return { env, host };
}

describe('release updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    document.head.innerHTML = shell('A');
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  });
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.head.replaceChildren();
  });

  it('compares the module entry and ignores prose, external scripts and the current release', async () => {
    expect(entryScript('See app/index-B.js')).toBeNull();
    expect(entryScript('<script type="module" src="https://example.org/app/index-B.js"></script>')).toBeNull();
    const { env } = start();
    env.fetchShell.mockResolvedValue(shell('A'));
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(env.refreshWorker).not.toHaveBeenCalled();
    expect(env.reload).not.toHaveBeenCalled();
  });

  it('waits through rendering and a locked, paused session, then restores the exact position once', async () => {
    const { env, host } = start();
    host.busy.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    host.busy.mockReturnValue(false);
    host.resumable.mockReturnValue(true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(TICK_MS * 3);
    expect(env.reload).not.toHaveBeenCalled();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(takeReopenRequest()).toEqual(story);
    expect(takeReopenRequest()).toBeNull();
  });

  it('does not reload behind a failed download and waits for a quiet reader', async () => {
    const { env } = start();
    env.cached.mockResolvedValue(false);
    env.reachable.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(env.reload).not.toHaveBeenCalled();
    document.dispatchEvent(new Event('scroll'));
    env.reachable.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(env.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(env.reload).toHaveBeenCalledTimes(1);
  });

  it('forces a marked release once even while a reader is playing', async () => {
    const { env, host } = start();
    host.busy.mockReturnValue(true);
    host.resumable.mockReturnValue(true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    env.fetchShell.mockResolvedValue('<meta name="pocket-reader-refresh" content="412">' + shell('B'));
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(takeReopenRequest()).toEqual(story);
  });

  it('does not force a later build that carries the same refresh marker', async () => {
    document.head.innerHTML = '<meta name="pocket-reader-refresh" content="412">' + shell('A');
    const { env, host } = start();
    host.busy.mockReturnValue(true);
    env.fetchShell.mockResolvedValue('<meta name="pocket-reader-refresh" content="412">' + shell('B'));
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(env.reload).not.toHaveBeenCalled();
  });

  it('checks again on reconnect and rate-limits a reload that landed back on the same build', async () => {
    const first = start().env;
    first.fetchShell.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(first.reload).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.reload).toHaveBeenCalledTimes(1);
    stop?.();
    const retry = start().env;
    await vi.advanceTimersByTimeAsync(CHECK_GAP_MS);
    expect(retry.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(retry.reload).toHaveBeenCalledTimes(1);
  });
});
