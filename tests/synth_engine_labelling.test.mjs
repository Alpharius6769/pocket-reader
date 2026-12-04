import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const audio = await readFile(new URL('../public/assets/js/audio_core.js', import.meta.url), 'utf8');

// ── A diagnostic that names the wrong engine sends you to the wrong code ────
//
// audio_core grew up Pocket-only, so every neural synthesis was logged as
// "Pocket synth" whichever engine produced it. That is not cosmetic. In one
// day it produced two field reports that pointed at the wrong subsystem:
//
//   * "Pocket TTS - bad performance for caching" from an iPhone 13 Pro Max that
//     resolved to KOKORO at startup ("This screen size belongs to the iPhone 12
//     Pro Max, 13 Pro Max or 14 Plus family"), has never loaded a Pocket model,
//     and whose every logged render was af_heart -- a Kokoro voice.
//   * "Pocket synth quality guard rejected paragraph" wrapping
//     `voice george_neutral failed: HTTP 404`, which is kokoro_worker.js's
//     error string, not Pocket's.

test('the engine is recorded as a field, not only in the prose', () => {
  // So a report can be filtered by engine without inferring it from a voice id.
  const telemetry = audio.slice(audio.indexOf('throughputMode: _isPocketThroughputCache(),'));
  assert.match(telemetry.slice(0, 300), /engine: _resolveActiveEngine\(\),/);
  const guard = audio.slice(audio.indexOf('function _logPocketQuality'), audio.indexOf('function _logPocketQuality') + 700);
  assert.match(guard, /engine: _resolveActiveEngine\(\),/);
});
