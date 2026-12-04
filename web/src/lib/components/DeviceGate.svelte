<script lang="ts">
  import { bridge } from '../core';
  import type { DeviceSupport } from '../core/bridge';
  import { attempt, downloadBlob } from '../actions';

  interface Props {
    support: DeviceSupport;
    /** Called once the device is known to be supported. */
    onsupported: () => void;
  }
  let { support: initial, onsupported }: Props = $props();

  // svelte-ignore state_referenced_locally
  let support = $state(initial);
  let asking = $state(false);
  let busy = $state(false);
  const hasDeviceVoice = typeof window.speechSynthesis?.speak === 'function';
  const choosing = $derived(asking || support.status === 'ask');

  async function choose(id: string) {
    await bridge().declareDevice(id);
    support = await bridge().deviceSupport();
    asking = false;
    if (support.status === 'supported') onsupported();
  }

  async function useDeviceVoice() {
    const success = await attempt(async () => {
      await bridge().setEngine('webspeech');
      return true;
    });
    if (success) onsupported();
  }

  async function backup() {
    busy = true;
    const res = await attempt(() => bridge().exportBackup());
    busy = false;
    if (res) downloadBlob(res.blob, res.filename);
  }
</script>

<main class="gate">
  <img src="./assets/img/pocket_reader_icon.webp" alt="" width="72" height="72" />
  {#if choosing}
    <h1>Which device is this?</h1>
    <p class="muted">The browser will not say, and it decides whether narration can run here. You are asked once.</p>
    <div class="options">
      {#each support.options as option (option.id)}
        <button class="btn btn-tonal btn-block" type="button" onclick={() => choose(option.id)}>{option.label}</button>
      {/each}
      {#if hasDeviceVoice}
        <button class="btn btn-block" type="button" onclick={useDeviceVoice}>Continue with Device Voice</button>
      {/if}
    </div>
  {:else}
    <h1>This device is not supported</h1>
    <p class="muted">
      {support.label ? `${support.label}: ` : ''}Pocket Reader needs an iPhone 16 or newer, an iPad with an M chip or A17 Pro, or a 2024 or newer
      Android flagship with 8 GB of memory. It also runs on computers.
    </p>
    <div class="options">
      <button class="btn btn-tonal btn-block" type="button" disabled={busy} onclick={backup}>
        {busy ? 'Preparing…' : 'Save my library to a file'}
      </button>
      <button class="btn btn-block" type="button" onclick={() => (asking = true)}>That is not my device</button>
    </div>
  {/if}
</main>

<style>
  .gate {
    min-height: 100dvh;
    max-width: 440px;
    margin: 0 auto;
    padding: calc(var(--safe-top) + 24px) 24px calc(var(--safe-bottom) + 24px);
    display: grid;
    align-content: center;
    justify-items: center;
    gap: 12px;
    text-align: center;
  }
  img {
    border-radius: 18px;
  }
  h1 {
    font-family: var(--font-read);
    font-size: var(--t-title1);
    font-weight: 700;
    text-wrap: balance;
  }
  .muted {
    font-size: var(--t-sub);
    text-wrap: pretty;
  }
  .options {
    width: 100%;
    display: grid;
    gap: 10px;
    margin-top: 12px;
  }
</style>
