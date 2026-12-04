<script lang="ts">
  import Copy from '@lucide/svelte/icons/copy';
  import Download from '@lucide/svelte/icons/download';
  import { onMount } from 'svelte';
  import { bridge, type Diagnostics } from '../core';
  import { attempt, downloadBlob } from '../actions';
  import { toast } from '../stores/ui';
  import Group from './Group.svelte';
  import Row from './Row.svelte';
  import Toggle from '../components/Toggle.svelte';
  import { createSupportReport, eraseSupportRecording, setSupportRecording, supportRecordingEnabled } from '../supportReport';

  let recording = $state(supportRecordingEnabled());
  let includeMessages = $state(false);
  let preparing = $state(false);
  let report = $state('');
  const filename = 'pocket-reader-diagnostics.json';

  function record(value: boolean) {
    if (setSupportRecording(value)) recording = value;
    else toast({ level: 'error', message: 'This browser could not save the recording preference.' });
  }

  function clearRecording() {
    eraseSupportRecording();
    report = '';
    toast({ level: 'success', message: 'Diagnostic recording cleared' });
  }

  async function prepare() {
    preparing = true;
    report = '';
    try {
      const result = await attempt(() => createSupportReport(bridge(), includeMessages));
      if (result) report = JSON.stringify(result, null, 2);
    } finally {
      preparing = false;
    }
  }

  function download() {
    downloadBlob(new Blob([report], { type: 'application/json' }), filename);
  }

  async function share() {
    const file = new File([report], filename, { type: 'application/json' });
    if (!navigator.canShare?.({ files: [file] })) {
      download();
      return;
    }
    try {
      await navigator.share({ files: [file], title: 'Pocket Reader diagnostics' });
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'AbortError') download();
    }
  }

  let d = $state<Diagnostics | null>(null);
  onMount(async () => {
    d = (await attempt(() => bridge().getDiagnostics())) ?? null;
  });

  function lockMinutes(s: Diagnostics['lockSessions'][number]) {
    const end = s.shownAt ?? (s as { lastEventAt?: number }).lastEventAt ?? s.hiddenAt;
    return Math.max(0, Math.round((end - s.hiddenAt) / 60000));
  }

  async function copy() {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report);
      toast({ level: 'success', message: 'Diagnostics copied' });
    } catch {
      toast({ level: 'error', message: 'Could not copy. Long-press the log to select it.' });
    }
  }
</script>

<Group title="Diagnostic report" footer="Recording is optional. It keeps the last 200 events for up to seven days on this device. Review the report and send it with your bug report when you’re ready.">
  <Row label="Record troubleshooting events" sub="Turn on, reproduce the issue, then create a report.">
    {#snippet trailing()}<Toggle label="Record troubleshooting events" checked={recording} onchange={record} />{/snippet}
  </Row>
  <Row label="Include log messages" sub="Messages may contain story titles or other text. Review before sharing.">
    {#snippet trailing()}<Toggle label="Include log messages" checked={includeMessages} disabled={preparing} onchange={(value) => { includeMessages = value; report = ''; }} />{/snippet}
  </Row>
  <Row label="Clear recorded events" onclick={clearRecording} />
</Group>
<button class="btn btn-tonal btn-block" type="button" disabled={preparing} onclick={prepare}>
  {preparing ? 'Preparing report…' : 'Create diagnostic report'}
</button>

{#if report}
  <section class="log-wrap report" aria-label="Diagnostic report preview">
    <h2 class="eyebrow">Review report</h2>
    <textarea class="log card" aria-label="Diagnostic report JSON" readonly value={report}></textarea>
    <button class="btn btn-tonal btn-block" type="button" onclick={share}>Share diagnostic report</button>
    <button class="btn btn-plain btn-block" type="button" onclick={download}><Download size={18} /> Download JSON</button>
    <button class="btn btn-plain btn-block" type="button" onclick={copy}><Copy size={18} /> Copy report</button>
  </section>
{/if}

{#if d}
  <Group title="App">
    <Row label="App" value={d.appVersion} />
    <Row label="Voice model" value={d.coreVersion || '—'} />
    <Row label="Service worker" value={d.serviceWorker} />
  </Group>
  <Group title="Device">
    <Row label="Device" sub={d.device} />
    <Row label="Memory headroom" value={d.memoryHeadroomMb ? `${d.memoryHeadroomMb} MB` : 'Unknown'} />
    <Row label="Threads" value={String(d.threads)} />
    <Row label="Cross-origin isolated" value={d.crossOriginIsolated ? 'Yes' : 'No'} />
  </Group>
  <Group title="Engine">
    <Row label="Engine" value={d.engine.engine} />
    <Row label="Status" value={d.engine.status} />
    <Row label="Backend" value={d.engine.backend ?? '—'} />
  </Group>
  <Group title="Locked-screen listening" footer="Each row is one stretch with the screen off while narrating. “Stopped” means narration was not running when you came back.">
    {#each [...d.lockSessions].reverse() as s (s.hiddenAt)}
      <Row
        label="{new Date(s.hiddenAt).toLocaleTimeString()} · {lockMinutes(s)} min"
        sub="{s.played} played ({s.staged} ready, {s.fromStorage} from storage, {s.synthesized} rendered late) · {s.rendered} rendered ahead{s.recovered ? ` · ${s.recovered} restarted` : ''}{s.playRefused ? ` · ${s.playRefused} refused` : ''}"
        value={s.ended === 'page-closed-while-hidden' ? 'Closed by the system' : s.stillPlaying ? 'Kept playing' : 'Stopped'}
      />
    {:else}
      <Row label="Nothing recorded yet" sub="Lock the phone while a story is playing, then come back here." />
    {/each}
  </Group>
  <section class="log-wrap">
    <h2 class="eyebrow">Recent log</h2>
    <pre class="log card">{#each d.recentLog as l, i (i)}<span class="lv-{l.level}">{new Date(l.at).toLocaleTimeString()} {l.level.toUpperCase().padEnd(5)} {l.message}
</span>{/each}</pre>
  </section>
{/if}

<style>
  .log-wrap {
    margin-bottom: 16px;
  }
  .report {
    margin-top: 16px;
  }
  .report .log {
    width: 100%;
    min-height: 14rem;
    max-height: 22rem;
    resize: vertical;
    margin-bottom: 8px;
  }
  .log-wrap .eyebrow {
    padding: 0 14px 8px;
  }
  .log {
    margin: 0;
    padding: 12px 14px;
    font: 0.75rem/1.5 ui-monospace, 'SF Mono', Menlo, monospace;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--ink-2);
    -webkit-user-select: text;
    user-select: text;
  }
  .lv-warn {
    color: var(--warn);
  }
  .lv-error {
    color: var(--danger);
  }
</style>
