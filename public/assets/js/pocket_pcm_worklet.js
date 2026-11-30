// Streams 24 kHz narration to the sound card's rate.
//
// Through a windowed-sinc filter, not linear interpolation. Between 24 and 48 kHz
// a straight line between samples dulls the top (-4 dB at 9 kHz) and mirrors the
// voice above 12 kHz only 10-20 dB down, which is the sound of a small, harsh
// loudspeaker. It also held one sample at every segment boundary: a faint tick
// several times a second. Paragraphs played from a file never had either.
const HALF_WIDTH = 24;
const PHASES = 512;
const RING = 4096;
const MASK = RING - 1;

function buildKernel(cutoff) {
  const width = HALF_WIDTH * 2;
  const table = new Float32Array((PHASES + 1) * width);
  for (let phase = 0; phase <= PHASES; phase += 1) {
    const fraction = phase / PHASES;
    let sum = 0;
    for (let tap = 0; tap < width; tap += 1) {
      const x = tap - HALF_WIDTH + 1 - fraction;
      const t = x / HALF_WIDTH;
      const window = Math.abs(t) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * t) + 0.08 * Math.cos(2 * Math.PI * t);
      const sinc = x === 0 ? cutoff : Math.sin(Math.PI * cutoff * x) / (Math.PI * x);
      table[phase * width + tap] = sinc * window;
      sum += sinc * window;
    }
    for (let tap = 0; tap < width; tap += 1) table[phase * width + tap] /= sum;
  }
  return table;
}

class PocketPcmStreamProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.current = null;
    this.offset = 0;
    this.ring = new Float32Array(RING);
    this.written = HALF_WIDTH;
    this.position = HALF_WIDTH;
    this.lastReal = 0;
    this.sourceSampleRate = 24000;
    this.playbackRate = 1;
    this.ended = false;
    this.drained = false;
    this._configure();
    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (data.type === 'configure') {
        this.sourceSampleRate = Math.max(8000, Number(data.sampleRate) || 24000);
        this.playbackRate = Math.max(0.5, Math.min(2, Number(data.playbackRate) || 1));
        this._configure();
      } else if (data.type === 'segment' && data.audio) {
        const segment = data.audio instanceof Float32Array ? data.audio : new Float32Array(data.audio);
        if (segment.length) this.queue.push(segment);
      } else if (data.type === 'end') {
        this.ended = true;
      } else if (data.type === 'stop') {
        this.queue.length = 0;
        this.current = null;
        this.lastReal = 0;
        this.ended = true;
      }
    };
  }

  _configure() {
    this.step = (this.sourceSampleRate / sampleRate) * this.playbackRate;
    this.kernel = buildKernel(0.97 * Math.min(1, 1 / this.step));
  }

  // The next source sample, or null when nothing is queued yet.
  _pull() {
    while (!this.current || this.offset >= this.current.length) {
      this.current = this.queue.shift() || null;
      this.offset = 0;
      if (!this.current) return null;
    }
    const value = this.current[this.offset];
    this.offset += 1;
    return Number.isFinite(value) ? value : 0;
  }

  _nextSample() {
    const base = Math.floor(this.position);
    while (this.written <= base + HALF_WIDTH) {
      const value = this._pull();
      // Waiting for the renderer: hold position so no audio is skipped. At the
      // end, silence runs the filter out.
      if (value === null && !this.ended) return 0;
      this.ring[this.written & MASK] = value ?? 0;
      this.written += 1;
      if (value !== null) this.lastReal = this.written;
    }
    const width = HALF_WIDTH * 2;
    const row = Math.round((this.position - base) * PHASES) * width;
    let sum = 0;
    for (let tap = 0; tap < width; tap += 1) {
      sum += this.kernel[row + tap] * this.ring[(base - HALF_WIDTH + 1 + tap) & MASK];
    }
    this.position += this.step;
    return sum > 1 ? 1 : sum < -1 ? -1 : sum;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    const left = output[0];
    const right = output[1] || left;
    const finished = () => this.ended && !this.queue.length && this.position >= this.lastReal + HALF_WIDTH;
    for (let index = 0; index < left.length; index += 1) {
      const value = finished() ? 0 : this._nextSample();
      left[index] = value;
      right[index] = value;
    }
    if (finished() && !this.drained) {
      this.drained = true;
      this.port.postMessage({ type: 'drained' });
    }
    return !this.drained;
  }
}

registerProcessor('pocket-pcm-stream', PocketPcmStreamProcessor);
