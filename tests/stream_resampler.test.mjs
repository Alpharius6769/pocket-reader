// Desktop plays paragraphs it has not saved as a stream, resampled from 24 kHz to
// the sound card's rate in an AudioWorklet. Linear interpolation there left the
// voice's mirror image 10 dB down at 9 kHz: harsh and thin, like a small speaker.
import test from 'node:test';
import assert from 'node:assert/strict';

const OUT = 48000;
let Processor;
let messages = [];
globalThis.sampleRate = OUT;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { postMessage: (m) => messages.push(m) }; } };
globalThis.registerProcessor = (_name, ctor) => { Processor = ctor; };
await import('../public/assets/js/pocket_pcm_worklet.js');

const send = (p, data) => p.port.onmessage({ data });
const pump = (p, blocks) => {
  const out = [];
  for (let i = 0; i < blocks; i += 1) {
    const o = [new Float32Array(128), new Float32Array(128)];
    p.process([], [o]);
    out.push(...o[0]);
  }
  return out;
};
const tone = (hz, n) => new Float32Array(n).map((_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / 24000));
const level = (out, hz) => {
  let a = 0; let b = 0; const n = 24000; const s = 8000;
  for (let i = 0; i < n; i += 1) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    a += w * out[s + i] * Math.cos((2 * Math.PI * hz * i) / OUT);
    b += w * out[s + i] * Math.sin((2 * Math.PI * hz * i) / OUT);
  }
  return 20 * Math.log10((Math.hypot(a, b) * 4) / n / 0.5 + 1e-9);
};
function play(hz, segment = 1920) {
  messages = [];
  const p = new Processor();
  send(p, { type: 'configure', sampleRate: 24000, playbackRate: 1 });
  const x = tone(hz, 24000);
  for (let i = 0; i < x.length; i += segment) send(p, { type: 'segment', audio: x.slice(i, i + segment) });
  send(p, { type: 'end' });
  return pump(p, 400);
}

test('the top of the voice is kept and its mirror image is not', () => {
  for (const hz of [1000, 6000, 9000]) {
    const out = play(hz);
    assert.ok(Math.abs(level(out, hz)) < 0.1, `${hz} Hz level ${level(out, hz)}`);
    assert.ok(level(out, 24000 - hz) < -60, `${hz} Hz image ${level(out, 24000 - hz)}`);
  }
});

test('segment boundaries leave no trace', () => {
  const pieces = play(1000, 480);
  const whole = play(1000, 24000);
  const worst = Math.max(...pieces.map((v, i) => Math.abs(v - whole[i])));
  assert.ok(worst < 1e-6, `difference ${worst}`);
});

test('every sample is played, then the stream reports it has drained once', () => {
  const out = play(1000);
  const last = out.findLastIndex((v) => Math.abs(v) > 1e-3);
  assert.ok(last > 47900 && last < 48100, `last audible sample ${last}`);
  assert.deepEqual(messages, [{ type: 'drained' }]);
});

test('waiting for the renderer loses nothing', () => {
  messages = [];
  const p = new Processor();
  send(p, { type: 'configure', sampleRate: 24000, playbackRate: 1 });
  send(p, { type: 'segment', audio: tone(1000, 4800) });
  let heard = pump(p, 200).filter((v) => v !== 0).length;
  assert.equal(messages.length, 0, 'an underrun is not the end');
  send(p, { type: 'segment', audio: tone(1000, 4800) });
  send(p, { type: 'end' });
  heard += pump(p, 200).filter((v) => v !== 0).length;
  assert.ok(heard > 18800, `heard ${heard} of 19200`);
  assert.deepEqual(messages, [{ type: 'drained' }]);
});

test('an empty stream that ends still drains, and stop is immediate', () => {
  messages = [];
  let p = new Processor();
  send(p, { type: 'end' });
  pump(p, 2);
  assert.deepEqual(messages, [{ type: 'drained' }]);
  p = new Processor();
  send(p, { type: 'segment', audio: tone(1000, 24000) });
  pump(p, 10);
  send(p, { type: 'stop' });
  assert.ok(pump(p, 2).every((v) => v === 0));
});

test('faster playback is filtered for the rate it plays at', () => {
  const p = new Processor();
  send(p, { type: 'configure', sampleRate: 24000, playbackRate: 2 });
  send(p, { type: 'segment', audio: tone(1000, 48000) });
  send(p, { type: 'end' });
  const out = pump(p, 400);
  assert.ok(Math.abs(level(out, 2000)) < 0.2);
});
