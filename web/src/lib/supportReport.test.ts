import { describe, expect, it } from 'vitest';
import { MockBridge } from './core/bridge.mock';
import { eraseSupportRecording, reportLog, setSupportRecording, watchSupportEvents } from './supportReport';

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

  it('records only after opting in, and stops and clears on request', async () => {
    localStorage.clear();
    const bridge = new MockBridge({});
    watchSupportEvents(bridge);
    const flush = () => window.dispatchEvent(new Event('pr:support-recording-flush'));
    await bridge.setSettings({ speed: 1.25 });
    flush();
    expect(localStorage.getItem('pr_support_events_v1')).toBeNull();

    expect(setSupportRecording(true)).toBe(true);
    await bridge.setSettings({ speed: 1.5 });
    flush();
    const active = JSON.parse(localStorage.getItem('pr_support_events_v1') ?? '[]');
    expect(active).toContainEqual(expect.objectContaining({ event: 'settings', fields: expect.objectContaining({ speed: 1.5 }) }));

    setSupportRecording(false);
    await bridge.setSettings({ speed: 1.75 });
    flush();
    expect(localStorage.getItem('pr_support_events_v1')).toBe(JSON.stringify(active));
    eraseSupportRecording();
    expect(localStorage.getItem('pr_support_events_v1')).toBeNull();
  });
});
