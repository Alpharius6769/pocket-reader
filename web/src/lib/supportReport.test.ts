import { describe, expect, it, vi } from 'vitest';
import { MockBridge } from './core/bridge.mock';
import { createSupportReport, eraseSupportRecording, reportLog, setSupportRecording, watchSupportEvents } from './supportReport';

describe('support reports', () => {
  it('keeps technical measurements and only includes messages by request', () => {
    const log = [{
      timestamp: '2026-12-04T18:00:00Z', level: 'WARN',
      message: 'Download timeout https://ao3.org/works/123?token=SECRET reader@example.org',
      details: { backend: 'wasm', timeoutMs: 15000, text: 'A private paragraph', issueUrl: 'https://example.org/auth?token=SECRET' },
      context: { url: 'https://example.org/private' },
    }];
    const [compact] = reportLog(log, false);
    expect(compact.category).toBe('network');
    expect(compact.metrics).toEqual({ timeoutMs: 15000, backend: 'wasm' });
    expect(compact).not.toHaveProperty('message');
    const [expanded] = reportLog(log, true);
    expect(expanded.message).toBe('Download timeout [URL] [email]');
    expect(JSON.stringify(expanded)).not.toMatch(/SECRET|A private paragraph|example\.org/);
  });

  it('exports paragraph render outcomes and fixed reason codes without story data', () => {
    const log = {
      level: 'WARN', message: 'Narration inference failed',
      details: {
        chapIdx: 2, paraIdx: 9, cacheOutcome: 'in-flight', renderSource: 'playback', failureReason: 'render-timeout',
        text: 'A private paragraph', storyKey: 'private-story',
      },
    };
    const [compact, unknownReason] = reportLog([log, {
      ...log, details: { ...log.details, failureReason: 'A private paragraph' },
    }], false);
    expect(compact.metrics).toEqual({
      chapIdx: 2, paraIdx: 9, cacheOutcome: 'in-flight', renderSource: 'playback', failureReason: 'render-timeout',
    });
    expect(unknownReason.metrics).not.toHaveProperty('failureReason');
    expect(JSON.stringify([compact, unknownReason])).not.toMatch(/A private paragraph|private-story/);
  });

  it('includes the current buffer in a one-time report with recording off', async () => {
    localStorage.clear();
    vi.stubGlobal('getNarrationAhead', () => ({ paragraphs: 7, target: 60, key: 'private-story' }));
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('crossOriginIsolated', false);
    try {
      const report = await createSupportReport(new MockBridge({ latency: 0 }));
      expect(report.recordingEnabled).toBe(false);
      expect(report.narration.bufferAhead).toEqual({ ready: 7, target: 60 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('records only after opting in, and stops and clears on request', async () => {
    localStorage.clear();
    const bridge = new MockBridge({ latency: 0 });
    watchSupportEvents(bridge);
    const flush = () => window.dispatchEvent(new Event('pr:support-recording-flush'));
    await bridge.setSettings({ speed: 1.25 });
    await bridge.play();
    bridge.pause();
    flush();
    expect(localStorage.getItem('pr_support_events_v1')).toBeNull();

    expect(setSupportRecording(true)).toBe(true);
    await bridge.setSettings({ speed: 1.5 });
    const { chapter, paragraph } = bridge.getPlayback().position;
    await bridge.play();
    bridge.pause();
    flush();
    const active = JSON.parse(localStorage.getItem('pr_support_events_v1') ?? '[]');
    expect(active).toContainEqual(expect.objectContaining({ event: 'settings', fields: expect.objectContaining({ speed: 1.5 }) }));
    expect(active.filter((e: { event: string }) => e.event === 'buffer-ahead').map((e: { fields: unknown }) => e.fields)).toEqual([
      { chapIdx: chapter, paraIdx: paragraph, ready: 1, target: 6 },
      { chapIdx: chapter, paraIdx: paragraph, ready: 6, target: 6 },
    ]);

    setSupportRecording(false);
    await bridge.setSettings({ speed: 1.75 });
    flush();
    expect(localStorage.getItem('pr_support_events_v1')).toBe(JSON.stringify(active));
    eraseSupportRecording();
    expect(localStorage.getItem('pr_support_events_v1')).toBeNull();
  });
});
