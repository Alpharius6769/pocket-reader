import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

// ── A Kokoro render reported milliseconds and nothing else ──────────────────
//
// Field report, iPhone 13 Pro Max: "bad performance for caching". Its log holds
// lines like "105358ms ... chars: 274" and, for every one of them, frames:
// null, realTimeFactor: null, wasmThreads: null, backend: null -- because those
// are Pocket pipeline fields and generate_done from the StyleTTS2 workers
// carried `{ audio, sampleRate }` and no telemetry at all.
//
// So the three candidate explanations -- a single-threaded (unisolated)
// session, a thread cap that does not suit the model, or superlinear cost in
// paragraph length -- could not be told apart from the report. Each render now
// says which.

test('the main thread already spreads a worker telemetry block into the log', async () => {
  const audio = await read('public/assets/js/audio_core.js');
  // This is what carries the new fields into the diagnostic report without any
  // engine-specific plumbing.
  assert.match(audio, /\.\.\.\(accepted\.result\?\.telemetry \|\| \{\}\),/);
});
