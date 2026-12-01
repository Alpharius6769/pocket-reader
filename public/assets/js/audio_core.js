import { getAudioChunk, saveAudioChunk } from './storage_core.js?v=storage-v63';
import {
  PRONUNCIATION_RULESET_VERSION,
  DEFAULT_POCKET_TEMPERATURE_PRESET,
  DEFAULT_POCKET_VOICE_SEED,
  DEFAULT_LSD_STEPS,
  getPocketTuningPreset,
  normalizePronunciationOverrides as normalizeTtsPronunciationOverrides,
} from './tts_pronunciation_core.js?v=pron-v39';
import {
  POCKET_ORT_VERSION,
  POCKET_CALIBRATION_VERSION,
  POCKET_ACCELERATION_VERSION,
  POCKET_WASM_MODEL_REVISION,
  POCKET_WEBGPU_MODEL_REVISION,
  POCKET_WEBGPU_BUNDLE,
  POCKET_GPU_RESIDENT_STATE_BYTES,
  normalizePocketBackend,
  readNarrationEngineOverride,
  writeNarrationEngineOverride,
  isKokoroVoice,
  DEVICE_VOICE_ENGINE,
  voicesForEngine,
  voiceGender,
  coerceVoiceForEngine,
  NARRATION_ENGINE_TIERS,
  KOKORO_VOICES,
  KOKORO_DEFAULT_VOICE,
  recommendedWasmThreadCount,
  recommendedPocketCacheWorkerCount,
  browserMajorVersion,
  detectMobilePlatform,
  isMobileLikePlatform,
  createProsodyDriftGuard,
  probePocketWebGpuEligibility,
  readPocketCalibration,
  writePocketCalibration,
  clearPocketCalibrations,
  calibrationStorageKey,
  buildOptimisticWebGpuCalibration,
  shouldPreferOptimisticWebGpu,
  readWebGpuDemotion,
  writeWebGpuDemotion,
  clearWebGpuDemotion,
  classifyPocketDeviceCapability,
  collectPocketDeviceCapability,
  resolvePocketExpressiveProsody,
  readPocketExpressiveChoice,
  writePocketExpressiveChoice,
  recordPocketTtsCalibration,
  readPocketDeviceBackendPreference,
  readPocketDeviceSetup,
  wasmThreadCandidates,
  POCKET_LIGHT_AFTER_LOST_LOADS,
  POCKET_LOAD_MARK_KEY,
  readLostPocketLoads,
} from './pocket_backend_policy.js?v=backend-v70';
import {
  POCKET_PERFORMANCE_POLICY_VERSION,
  shouldRetryPocketQuality,
} from './pocket_performance_policy.js?v=performance-v2';
import { prLocal, prSession } from './safe_storage.js?v=safe-storage-v1';
import { ui, lastStatus } from './core_events.js?v=core-events-v11';

window.isPlaying = false;
window.currentAudio = null;
let neuralState = 'idle';
window._neuralState = () => neuralState;
let neuralStateChangedAt = Date.now();
window._neuralStateAgeMs = () => Date.now() - neuralStateChangedAt;
window._pocketLoadTelemetry = { progress: 0, lastProgressAt: 0, loadedBytes: 0, totalBytes: 0, asset: null };

// ── Full-quality models, with a way back ─────────────────────────────────────
// WebKit kills a page that asks for too much memory without raising anything a
// script can see. So a load in progress leaves a mark, an orderly exit or a
// finished load clears it, and a mark still there at the next load means the
// last one took the page down. Twice, and this device uses the lighter set.
let _pocketLoadMarked = false;
function _readPocketLoadMark() {
  try { return JSON.parse(localStorage.getItem(POCKET_LOAD_MARK_KEY) || 'null') || {}; } catch (_) { return {}; }
}
function _writePocketLoadMark(mark) {
  try { localStorage.setItem(POCKET_LOAD_MARK_KEY, JSON.stringify(mark)); } catch (_) {}
}
function _beginPocketLoad() {
  const mark = _readPocketLoadMark();
  const lost = (Number(mark.lost) || 0) + (mark.pending ? 1 : 0);
  _pocketLoadMarked = true;
  _writePocketLoadMark({ pending: true, lost });
}
function _endPocketLoad(finished) {
  if (!_pocketLoadMarked) return;
  _pocketLoadMarked = false;
  const lost = Number(_readPocketLoadMark().lost) || 0;
  // A full-quality load that finished settles it. One that finished on the
  // lighter set proves only that the lighter set fits.
  _writePocketLoadMark({ pending: false, lost: finished === true && lost < POCKET_LIGHT_AFTER_LOST_LOADS ? 0 : lost });
}
window.addEventListener('pagehide', () => _endPocketLoad(false));
function _pocketFullQuality() {
  if (window.userProfile?.settings?.lowMemoryMode === true) return false;
  return readLostPocketLoads(localStorage) < POCKET_LIGHT_AFTER_LOST_LOADS;
}

let _pocketDeviceCapability = classifyPocketDeviceCapability({
  userAgent: navigator.userAgent || '',
  deviceMemory: navigator.deviceMemory,
  hardwareConcurrency: navigator.hardwareConcurrency,
  saveData: navigator.connection?.saveData,
  lowMemoryMode: window.userProfile?.settings?.lowMemoryMode === true,
});
window._pocketDeviceCapability = _pocketDeviceCapability;

window.refreshPocketDeviceCapability = async function refreshPocketDeviceCapability() {
  _pocketDeviceCapability = await collectPocketDeviceCapability({
    storage: localStorage,
    lowMemoryMode: window.userProfile?.settings?.lowMemoryMode === true,
  });
  window._pocketDeviceCapability = _pocketDeviceCapability;
  return _pocketDeviceCapability;
};
window.isPocketDeviceConstrained = () => _pocketDeviceCapability?.constrained !== false;
window.isPocketDeviceMemorySafeMode = () => _pocketDeviceCapability?.memorySafeInference !== false;
window.shouldPocketPrefetchFullStoryVoices = () => _pocketDeviceCapability?.fullStoryVoicePrefetch === true;
window.isPocketExpressiveProsodyEnabled = () => resolvePocketExpressiveProsody({
  capability: _pocketDeviceCapability,
  storage: localStorage,
});
window.setPocketExpressiveProsodyChoice = (enabled) => {
  const choice = enabled ? 'enabled' : 'disabled';
  writePocketExpressiveChoice(localStorage, choice);
  if (window.userProfile?.settings) window.userProfile.settings.expressiveProsody = enabled === true;
  const toggle = document.getElementById('expressive-prosody-toggle');
  if (toggle) {
    toggle.checked = enabled === true;
    toggle.dataset.prInitialized = '1';
    toggle.dataset.prLast = String(toggle.checked);
  }
  return choice;
};
window.getPocketExpressiveProsodyChoice = () => readPocketExpressiveChoice(localStorage);
window.refreshPocketDeviceCapability().catch(() => {});
const POCKET_TTS_INIT_PENDING_KEY = 'pr_pocket_tts_init_pending_v1';
let _pocketInitializationMs = 0;
let _pocketTtsCalibrationRecorded = false;
try {
  const priorCapability = JSON.parse(localStorage.getItem('pr_pocket_device_capability_v1') || 'null');
  _pocketTtsCalibrationRecorded = priorCapability?.ttsCalibration?.initializationSucceeded === true
    && Number.isFinite(priorCapability?.ttsCalibration?.realTimeFactor);
  if (localStorage.getItem(POCKET_TTS_INIT_PENDING_KEY)) {
    recordPocketTtsCalibration(localStorage, { initializationSucceeded: false, interrupted: true });
  }
} catch (_) {}

function _setNeuralState(nextState) {
  const changed = neuralState !== nextState;
  neuralState = nextState;
  neuralStateChangedAt = Date.now();
  if (changed) {
    try { ui.engineState(nextState, window._resolveActiveEngine?.() || 'pocket'); } catch (_) {}
  }
}
// Read-only view of the engine lifecycle for the v2 bridge.
window.getNarrationEngineStatus = () => neuralState;

// ── Voice lists and normalization layer ──────────────────────────────────────
const POCKET_VOICES = window.POCKET_VOICES || [];
const POCKET_DEFAULT_VOICE = window.POCKET_DEFAULT_VOICE || 'paul';
const POCKET_SAFE_EMOTIONS = ['neutral', 'calm', 'happy', 'sad', 'worried', 'surprised', 'tired', 'frustrated'];
const POCKET_GATED_EMOTIONS = ['anger', 'excited', 'enthused', 'shout'];
const POCKET_ALL_EMOTIONS = [...POCKET_SAFE_EMOTIONS, ...POCKET_GATED_EMOTIONS, 'confused'];
const POCKET_BALANCED_EMOTIONS = ['neutral', 'calm', 'happy', 'sad', 'worried', 'surprised', 'tired', 'frustrated'];
const POCKET_BALANCED_EMOTION_MAP = {
  anger: 'frustrated',
  excited: 'happy',
  enthused: 'happy',
  shout: 'surprised',
  confused: 'worried',
};
const POCKET_EMOTION_PATTERN = new RegExp(`_(${POCKET_ALL_EMOTIONS.join('|')})$`);
// Pocket audio cache keys are position-based, so anything that shifts chapter
// or paragraph indices must invalidate them: embedded AO3 metadata removal and
// outline-less chapter splitting both do, and reusing old audio across such a
// change plays the wrong paragraph with nothing to detect it. Bump on any
// change to how a paragraph is rendered as well, so cached audio re-renders
// rather than mixing engines.
// narrv22: two changes to how the audio is actually produced. Unconstrained
// devices decode through the FP16 Mimi vocoder rather than the INT8 one, and the
// WASM decode block is the per-channel rebuild (23.31 dB latent SNR against the
// FP16 master, where the original per-tensor export scored 9.89). Both change
// the waveform, so nothing cached under an older generation may be replayed.
// narrv24: english_2026-10 (~110M) ready-made Kyutai voices, preset temp 0.3.
// narrv25: every per-emotion temperature +0.015 (a little more expression).
// narrv26: per-channel english_2026-10 models everywhere, FP16 vocoder on phones.
const POCKET_NARRATION_CACHE_VERSION = 'narrv26';
const POCKET_BACKEND_CACHE_VERSION = 'backendv2';
// Kokoro's render-shape version. Bump whenever anything that changes the audio
// for the same (text, voice) changes: the chunk cap, the clause rejoin, the
// phonemizer, or the model revision. v2 = text now goes through
// normalizeForPocketTts (pronunciation overrides, contractions, [Ns] strip).
// Back to v2 deliberately: the v3 model swap was measured and reverted, so the
// engine is once again the exact one that rendered every v2 entry. Returning the
// key restores those caches instead of forcing a third full re-render for a
// render that is now identical again.
// Known edge: on engines older than Safari 17.4 / Chrome 124 the espeak data
// package previously failed to unpack (see the polyfill in kokoro_worker), so
// v2 audio cached on THOSE devices was rendered without espeak's dictionaries.
// Reverting the key re-serves it. That is not a regression -- it is the state
// they were already in -- and fixing it would cost everyone else a re-render.
const KOKORO_NARRATION_CACHE_VERSION = 'kokorov4'; // kokorov4: punctuation pauses at 60%
const NEURAL_CACHE_VERSIONS = Object.freeze({
  kokoro: KOKORO_NARRATION_CACHE_VERSION,
});

// Kokoro is the single-session StyleTTS2 engine. Everything that differs from
// Pocket (cache tagging, tag variants, voice resolution, the backend plan)
// branches on this predicate rather than on an engine name, so a future engine
// of the same family is added in one place.
function _isStyleTts2Engine(engine) {
  return engine === 'kokoro';
}
// Identity-anchored voice pack subpath on B2 (see Back end/tools/build_anchored_pack_v2.py).
// Every v2 emotion state shares a neutral identity anchor, so emotion switches keep
// the same perceived speaker. Loader falls back to the legacy v1 files when a v2
// asset is missing (e.g. before/during upload).
const POCKET_VOICE_PACK_PATH = 'v3/';
// Bump when v2 files are rebuilt in place on B2: busts Cache Storage + the CF
// edge cache, which key by full URL. r2 = pitch-matched anchors.
// r3 = shorter anchor (2.4s) + longer emotion clip for more expressive states.
const POCKET_VOICE_PACK_REV = 'r1';
// chunkv4: sentence splitting no longer breaks on ellipses, abbreviations or
// initials, closing quotes stay with their sentence, and an over-cap sentence
// is cut at a clause mark instead of an arbitrary word. Every seam in a
// paragraph moves, so cached audio from chunkv3 must not be replayed.
// chunkv5: a quotation is never split across chunks and never ends one
// (the dropped "Hey!"), ellipses render as "..", and expanded contractions
// keep their capital.
const POCKET_CHUNKING_VERSION = 'chunkv5';
const POCKET_ARTIFACT_GUARD_VERSION = 'agv3'; // agv3: fatal-only, single identity-preserving retry
const POCKET_PAUSE_PROFILE_VERSION = 'pausev3'; // pausev3: shorter punctuation gaps + in-paragraph silence limiter (paragraph gap unchanged)
const POCKET_PARAGRAPH_PAUSE_SEC = 0.5;

// Per-emotion sampling temperature. Stability outranks expressiveness here.
//
// These used to run 0.82-0.95, hard against the worker's 0.95 clamp at the top
// end. A 20-30 minute desktop listen at those values reported exactly what a
// too-hot zero-shot flow-LM does over long form: words repeated every few
// paragraphs, pitch climbing inside long quotes, and a distorted tail that
// usually took a word's pronunciation down with it. The whole table has come
// down by roughly 0.08-0.12, and nothing reaches the clamp any more.
//
// The SPREAD is deliberately kept -- calm still sits well below shout, so the
// emotion pass is still audible. It is the absolute ceiling that was the
// problem, not the fact that emotions differ from each other.
// Per-emotion sampling temps around Kyutai's 0.3 default. These USED to sit
// at 0.72-0.87 and silently overrode the preset; they are now the small
// expressive offsets on top of that recipe, not a second hot band.
// +0.015 on every state, 2026-11-26 (owner: "raise emotional resonance just a
// hair more across the board"). Most narration is classed calm, so a change
// only to the loud states would barely be heard; the spread between states is
// unchanged and nothing approaches the worker's 0.5 clamp.
const POCKET_BALANCED_TEMP_CAPS = {
  neutral: 0.315,
  calm: 0.295,
  sad: 0.325,
  tired: 0.305,
  worried: 0.335,
  happy: 0.335,
  surprised: 0.345,
  frustrated: 0.345,
};
const POCKET_FULL_TEMP_CAPS = {
  neutral: 0.315,
  calm: 0.295,
  sad: 0.325,
  tired: 0.315,
  confused: 0.335,
  worried: 0.345,
  happy: 0.355,
  enthused: 0.365,
  surprised: 0.365,
  frustrated: 0.365,
  excited: 0.375,
  anger: 0.375,
  shout: 0.395,
};
function _normalizeVoice(engine, voice) {
  if (engine !== 'pocket') return voice || '';
  const saved = window.userProfile?.settings?.pocketVoice || POCKET_DEFAULT_VOICE;
  const canonical = typeof window.canonicalPocketVoice === 'function'
    ? window.canonicalPocketVoice(voice || saved)
    : String(voice || saved || POCKET_DEFAULT_VOICE).toLowerCase().trim();
  if (POCKET_VOICES.includes(canonical) || window.POCKET_VOICE_ASSET_IDS?.includes(canonical)) {
    return canonical;
  }
  return POCKET_DEFAULT_VOICE;
}

function _baseVoiceId(voice) {
  const normalized = _normalizeVoice('pocket', voice);
  if (POCKET_VOICES.includes(normalized)) return normalized;
  const match = normalized.match(POCKET_EMOTION_PATTERN);
  const base = match ? normalized.slice(0, -match[0].length) : normalized;
  return POCKET_VOICES.includes(base) ? base : POCKET_DEFAULT_VOICE;
}

function _emotionFromAssetVoice(voice) {
  const normalized = _normalizeVoice('pocket', voice);
  const match = normalized.match(POCKET_EMOTION_PATTERN);
  return match ? match[1] : null;
}

function _emotionMode() {
  const raw = window.currentStory?.narrationPreset?.emotion || window.userProfile?.settings?.voiceEmotionMode || 'balanced';
  // 'full' is the TIER name (POCKET_PROSODY_TIERS); 'expressive' is the MODE
  // name. The story-preset dialog offered the tier name, so every story saved
  // with "Full" fell through to balanced here. The dialog now offers the mode
  // name; this accepts the ones already stored instead of quietly ignoring them.
  const mode = raw === 'full' ? 'expressive' : raw;
  return ['neutral', 'balanced', 'expressive'].includes(mode) ? mode : 'balanced';
}

function _detectPocketEmotion(text) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  if (!raw.trim()) {
    return {
      emotion: 'neutral',
      rawEmotion: 'neutral',
      score: 0,
      threshold: 0,
      confidence: 0,
      evidenceCount: 0,
      highConfidence: false,
      scores: {},
    };
  }

  const words = raw.match(/[a-zA-Z]{2,}/g) || [];
  const uppercaseWords = words.filter((word) => word.length > 2 && word === word.toUpperCase());
  const emphatic = /!!|\?!|!\?/.test(raw) || (uppercaseWords.length >= 2 && uppercaseWords.length / Math.max(words.length, 1) > 0.35);
  const scores = {
    calm: 0,
    happy: 0,
    sad: 0,
    worried: 0,
    surprised: 0,
    tired: 0,
    frustrated: 0,
    anger: 0,
  };
  const add = (emotion, pattern, weight) => {
    const matches = lower.match(pattern);
    if (matches) {
      scores[emotion] += matches.length * weight;
      evidenceCount += matches.length;
    }
  };
  let evidenceCount = 0;

  // Lexicons cover how prose actually carries emotion, not just the names of
  // emotions. Fiction almost never writes "he was angry" — it writes a dialogue
  // tag ("snapped", "spat") or a physical reaction ("jaw tight", "slammed").
  // The original lists held only the explicit words, so ordinary narrative
  // scored zero: `"Get away from me!" she shouted, shoving the table` matched
  // nothing at all and rendered in flat neutral.
  //
  // Sensitivity here is safe because it is not the last word. _planEmotionFor()
  // runs this same detector across a whole chapter and applies hysteresis
  // (dwell + quiet-exit), so an emotion must be *sustained* to change the
  // conditioning reference. Detection finds candidates; the plan decides.
  add('anger', /\b(angry|anger|furious|fury|rage|raging|hate|hated|hatred|snarl|snarled|snarling|growl|growled|growling|murder|murdered|seethe|seething|snapped|spat|slammed|shouted|shouting|yelled|yelling|roared|roaring|bellowed|glare|glared|glaring|fists?|teeth clenched|jaw (tight|clenched))\b/g, 3);
  add('happy', /\b(excited|thrilled|amazing|wonderful|fantastic|delighted|delight|laugh|laughed|laughing|laughter|grin|grinned|grinning|smile|smiled|smiling|cheer|cheered|cheering|beamed|beaming|joy|joyful|glee|bright(ly)?|radiant|hugged|elated)\b/g, 2);
  add('sad', /\b(sad|sadness|sorrow|cry|cried|crying|tears|tearful|weep|wept|weeping|sob|sobbed|sobbing|death|dead|died|dying|loss|lost her|lost him|grief|grieving|mourn|mourned|mourning|lonely|loneliness|heartbroken|ache|aching|hollow|empty|never (again|come back)|gone forever)\b/g, 2.5);
  // Grief is very often carried entirely by gesture, with no emotional word
  // anywhere in the paragraph — "he put his head in his hands. It was over."
  // scored a flat zero against the vocabulary list above. These are the common
  // fiction constructions, not a rewrite of the lexicon; a keyword detector
  // will still miss grief that is purely implied, which is an accepted ceiling
  // of this approach rather than something to keep patching case by case.
  add('sad', /\b(head in (his|her|their) hands|buried (his|her|their) face|shoulders shook|voice broke|choked up|it was over|nothing (would|could) bring)\b/g, 2.5);
  add('worried', /\b(worry|worried|worrying|fear|feared|fearful|afraid|scared|scaring|terror|terrified|danger|dangerous|threat|threatened|anxious|anxiety|nervous|panic|panicked|dread|dreaded|uneasy|tense|tensed|trembl(e|ed|ing)|shivered|shivering|held (his|her|their) breath|heart (pounding|racing|hammering))\b/g, 2.5);
  add('surprised', /\b(suddenly|sudden|gasp|gasped|gasping|startled|startling|surprise|surprised|shock|shocked|stunned|flinch|flinched|jolted|blinked|stared|whirled|spun around|froze)\b/g, 2);
  add('tired', /\b(tired|tiredness|sleepy|exhausted|exhaustion|weary|wearily|yawn|yawned|yawning|weakly|drained|slept|sleepless|worn out|heavy(-| )lidded|dragging|slumped|collapsed onto)\b/g, 2.5);
  add('frustrated', /\b(frustrated|frustration|annoyed|annoying|irritated|irritation|impossible|ugh|groan|groaned|groaning|muttered|muttering|sighed|sighing|exasperated|gritted|rolled (his|her|their) eyes)\b/g, 2);
  add('calm', /\b(softly|quietly|quiet|gently|gentle|calm|calmly|peaceful|peacefully|still(ness)?|whisper|whispered|whispering|murmur|murmured|murmuring|soothing|serene|hush(ed)?|slowly|drifted)\b/g, 2);

  if (emphatic) {
    if (scores.anger >= 3) scores.anger += 1.5;
    if (scores.happy >= 2) scores.happy += 1;
    if (scores.surprised >= 2) scores.surprised += 1;
    evidenceCount += 1;
  }

  let best = 'neutral';
  let bestScore = 0;
  Object.entries(scores).forEach(([emotion, score]) => {
    if (score > bestScore) {
      best = emotion;
      bestScore = score;
    }
  });

  // 2.05 meant a single weight-2 match (happy, surprised, frustrated, calm)
  // scored 2.00 and lost to the threshold by 0.05 — so those four emotions were
  // effectively unreachable on one keyword, no matter how clear it was.
  // "She laughed, bright and sudden" landed at confidence 0.98 and rendered
  // neutral. 2.0 lets one unambiguous signal count; short paragraphs still need
  // a strong (2.5-3 weight) word.
  const threshold = words.length < 12 ? 3.0 : 2.0;
  const confidence = threshold > 0 ? bestScore / threshold : 0;
  let emotion = bestScore < threshold ? 'neutral' : best;
  return {
    emotion,
    rawEmotion: best,
    score: Number(bestScore.toFixed(2)),
    threshold,
    confidence: Number(confidence.toFixed(2)),
    evidenceCount,
    highConfidence: (confidence >= 1.25 && evidenceCount >= 1) || (confidence >= 1.0 && evidenceCount >= 2),
    scores,
  };
}

// ── Deterministic per-chapter emotion plan ───────────────────────────────────
// Per-chunk keyword voting makes narration flip conditioning files sentence to
// sentence. Each {voice}_{emotion}.safetensors is a snapshot of a *different
// reference recording*, so rapid switches read as identity drift ("the narrator
// became a different person"). The plan runs the same detector over a chapter's
// paragraphs IN ORDER exactly once, then applies hysteresis so emotion switches
// are rare, sustained, and — because the pass is deterministic — identical
// across live playback, background caching, prefetch order, and re-listens.
const EMOTION_PLAN_VERSION = 'plan-v3'; // v3: longer dwell so emotion switches are rarer
const EMOTION_PLAN_DWELL = 4;       // paragraphs to hold an emotion after switching
const EMOTION_PLAN_QUIET_EXIT = 3;  // consecutive quiet paragraphs before neutral
const _emotionPlans = new Map();

function _lookupChapterParagraphs(storyTitle, chapIdx) {
  const stories = [];
  if (window.currentStory) stories.push(window.currentStory);
  if (Array.isArray(window.userProfile?.library)) stories.push(...window.userProfile.library);
  for (const story of stories) {
    if (!story || story.title !== storyTitle) continue;
    const chap = story.chapters?.[chapIdx];
    if (chap && Array.isArray(chap.paragraphs)) return chap.paragraphs;
  }
  return null;
}

function _buildEmotionPlan(paragraphs) {
  const plan = new Array(paragraphs.length);
  let current = 'neutral';
  let dwell = 0;        // paragraphs remaining before another switch is allowed
  let quietRun = 0;     // consecutive low-signal paragraphs while non-neutral
  let pendingEmotion = null;
  let pendingRun = 0;   // consecutive paragraphs voting for pendingEmotion

  for (let i = 0; i < paragraphs.length; i++) {
    const info = _detectPocketEmotion(paragraphs[i] || '');
    const detected = info.emotion;
    const quiet = info.score < info.threshold * 0.5;

    if (dwell > 0) dwell--;

    if (detected !== 'neutral' && detected === pendingEmotion) {
      pendingRun++;
    } else if (detected !== 'neutral') {
      pendingEmotion = detected;
      pendingRun = 1;
    } else {
      pendingEmotion = null;
      pendingRun = 0;
    }

    if (detected === current) {
      quietRun = 0;
    } else if (detected !== 'neutral') {
      // Switch on high single-paragraph confidence, clear detection (confidence >= 1.0),
      // or a sustained two-paragraph vote, and never inside the post-switch dwell window.
      // 0.75 (was 0.9): lets moderately-voiced scenes reach their emotion state
      // instead of staying neutral — the pitch-matched pack keeps timbre stable
      // enough that the extra switches no longer read as speaker changes.
      const sustained = pendingRun >= 2 && info.confidence >= 0.75;
      if (dwell === 0 && (info.highConfidence || sustained || (info.confidence >= 1.0 && detected !== 'neutral'))) {
        current = detected;
        dwell = EMOTION_PLAN_DWELL;
        quietRun = 0;
      }
    } else if (current !== 'neutral') {
      // Return to neutral only after a sustained quiet stretch, so a single
      // signal-free paragraph mid-scene doesn't bounce the conditioning file.
      quietRun = quiet ? quietRun + 1 : 0;
      if (dwell === 0 && quietRun >= EMOTION_PLAN_QUIET_EXIT) {
        current = 'neutral';
        quietRun = 0;
      }
    }

    plan[i] = current;
  }
  return plan;
}

function _planEmotionFor(ctx) {
  if (!ctx || ctx.storyTitle == null || ctx.chapIdx == null || ctx.paraIdx == null) return null;
  const key = `${EMOTION_PLAN_VERSION}::${ctx.storyTitle}::${ctx.chapIdx}::${_emotionMode()}`;
  let plan = _emotionPlans.get(key);
  if (!plan) {
    const paragraphs = _lookupChapterParagraphs(ctx.storyTitle, ctx.chapIdx);
    if (!paragraphs) return null;
    if (_emotionPlans.size > 24) _emotionPlans.clear();
    plan = _buildEmotionPlan(paragraphs);
    _emotionPlans.set(key, plan);
  }
  const emotion = plan[ctx.paraIdx];
  return typeof emotion === 'string' ? emotion : null;
}

function _balancedLowConfidenceFallback(emotion, emotionInfo) {
  const scores = emotionInfo?.scores || {};
  if (emotion === 'surprised') {
    if ((scores.happy || 0) >= (scores.worried || 0) && (scores.happy || 0) > 0) return 'happy';
    if ((scores.worried || 0) > 0 || (scores.sad || 0) > 0) return 'worried';
    return 'calm';
  }
  if (emotion === 'frustrated') {
    if ((scores.worried || 0) > 0 || (scores.anger || 0) > 0) return 'worried';
    return 'calm';
  }
  return POCKET_BALANCED_EMOTION_MAP[emotion] || emotion;
}

// Returns the DELIVERY emotion for a paragraph: what sets its sampling
// temperature (POCKET_BALANCED_TEMP_CAPS / POCKET_FULL_TEMP_CAPS) and seed.
//
// It used to be clipped to the emotions the voice has reference FILES for.
// Every shipped voice has only a neutral file, so every paragraph resolved to
// neutral and expressive narration rendered at one flat temperature -- the
// benchmark showed calm, happy, sad, worried, surprised and frustrated all
// detected and all discarded. Which file is loaded is a separate question,
// answered by resolvePocketAssetVoiceId, which already falls back to the
// voice's neutral file: the timbre stays the same narrator, and only the
// delivery moves. That is the "gentle" emotion v2 ships: balanced caps span
// 0.28-0.33, and the chapter plan's dwell keeps changes rare.
function _resolveEmotionForVoice(baseVoice, requestedEmotion, emotionInfo = null) {
  const mode = _emotionMode();
  const emotion = POCKET_ALL_EMOTIONS.includes(requestedEmotion) ? requestedEmotion : 'neutral';
  if (mode === 'neutral') return 'neutral';
  const voice = window.POCKET_VOICE_PACK?.voices?.find((candidate) => candidate.id === baseVoice);
  const available = mode === 'expressive' ? POCKET_ALL_EMOTIONS : POCKET_SAFE_EMOTIONS;
  const fallbacks = voice?.fallbackEmotions || {};
  let resolved;

  if (mode === 'balanced') {
    if ((emotion === 'surprised' || emotion === 'frustrated') && !emotionInfo?.highConfidence) {
      resolved = _balancedLowConfidenceFallback(emotion, emotionInfo);
    } else {
      resolved = POCKET_BALANCED_EMOTION_MAP[emotion] || emotion;
    }
  } else {
    resolved = emotion;
  }

  if (mode === 'balanced' && !POCKET_BALANCED_EMOTIONS.includes(resolved)) {
    resolved = POCKET_BALANCED_EMOTION_MAP[resolved] || fallbacks[resolved] || 'neutral';
  }
  if (mode !== 'expressive' && POCKET_GATED_EMOTIONS.includes(resolved)) {
    resolved = fallbacks[resolved] || 'neutral';
  }
  if (!available.includes(resolved)) {
    resolved = fallbacks[resolved] || 'neutral';
  }
  if (mode === 'balanced' && !POCKET_BALANCED_EMOTIONS.includes(resolved)) {
    resolved = POCKET_BALANCED_EMOTION_MAP[resolved] || 'neutral';
  }
  if (!available.includes(resolved)) resolved = 'neutral';
  return resolved;
}

const _resolveActiveEngine = window._resolveActiveEngine;

// Auto-recovery: Clear cached neural voice assets once before engine loads
async function _clearCorruptedCacheOnce() {
  if (prLocal.getItem('pr_cache_cleared_v4')) return;
  if ('caches' in window) {
    try {
      await caches.delete('pocket-voices');
      localStorage.setItem('pr_cache_cleared_v4', 'true');
      console.log('Successfully cleared neural voice cache.');
    } catch (e) {
      console.error('Cache clear error:', e);
    }
  }
}

// Assemble per-generation prosody options for the Pocket worker from user
// settings. Returns null when every expressive feature is at its default so the
// worker stays on its exact original code path (no behaviour change unless the
// user opts in). Pause tags default ON — harmless when no [Ns] tags are present.
function _normalizePronunciationOverridesForTts() {
  const s = window.userProfile?.settings || {};
  const storyOverrides = window.currentStory?.narrationPreset?.pronunciationOverrides;
  return normalizeTtsPronunciationOverrides([
    ...(Array.isArray(storyOverrides) ? storyOverrides : []),
    ...(Array.isArray(s.pronunciationOverrides) ? s.pronunciationOverrides : []),
  ]);
}

function _hashCachePart(value) {
  let hash = 2166136261;
  const text = String(value || '');
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(36);
}

function _pronunciationOverrideHash() {
  return _hashCachePart(JSON.stringify(_normalizePronunciationOverridesForTts()));
}

function _pocketTemperaturePresetName() {
  const s = window.userProfile?.settings || {};
  const mode = _emotionMode();
  const requested = ['stable', 'balanced', 'expressive'].includes(s.pocketTemperaturePreset)
    ? s.pocketTemperaturePreset
    : DEFAULT_POCKET_TEMPERATURE_PRESET;
  return getPocketTuningPreset(requested, mode).name;
}

function _pocketTuningConfig() {
  const mode = _emotionMode();
  const preset = getPocketTuningPreset(_pocketTemperaturePresetName(), mode);
  // One LSD step, always, so the fused 4-frame decode block
  // (flow_lm_decode_block4_int8 / flow_lm_unified_block4_int8) and the WebGPU R3
  // pipeline can run. The four-step "benchmark quality" alternative is gone --
  // see DEFAULT_LSD_STEPS in tts_pronunciation_core.js for why it never earned
  // its keep.
  return {
    presetName: preset.name,
    temperature: preset.temperature,
    lsdSteps: DEFAULT_LSD_STEPS,
  };
}

function _pocketVoiceSeed() {
  const explicit = window.userProfile?.settings?.pocketVoiceSeed;
  if (explicit != null && String(explicit).length > 0) return String(explicit);
  return DEFAULT_POCKET_VOICE_SEED;
}

// ── Long-form prosody drift guard ───────────────────────────────────────────
// Expressive narration raises sampling temperature, and higher temperature is
// exactly what destabilizes a long listen: artifacts accumulate over dozens of
// paragraphs rather than showing up on the first one. So expressiveness is not
// a fixed setting here — it is a tier that automatically steps down when this
// session starts producing quality-guard failures, and steps back up after a
// clean run.
//
// Tiers, in descending order: 'full' (POCKET_FULL_TEMP_CAPS) -> 'balanced'
// (POCKET_BALANCED_TEMP_CAPS) -> 'neutral' (emotion detection disabled
// entirely). Stability outranks expressiveness, so the guard only ever
// de-escalates on evidence and re-escalates on a sustained clean streak.
const _prosodyDrift = createProsodyDriftGuard();

// The tier is frozen for the whole chapter. The guard still learns from every
// paragraph, but its verdict only takes effect at the next chapter boundary:
// switching expressiveness between two consecutive paragraphs is itself heard
// as the narrator changing character, which is the drift this guard exists to
// prevent. A change of emotion mode in Settings re-freezes immediately.
let _frozenProsodyTier = null;
function _effectiveProsodyTier() {
  const mode = _emotionMode();
  if (!_frozenProsodyTier || _frozenProsodyTier.mode !== mode) {
    _frozenProsodyTier = { mode, tier: _prosodyDrift.effectiveTier(mode) };
  }
  return _frozenProsodyTier.tier;
}

// Only a real artifact is evidence against expressiveness: a fatal verdict on
// audio that was actually rendered. A timeout, a worker error or a yield has
// no audio to judge, and a soft warning is not a failure -- counting those let
// ordinary scheduling noise flatten the narrator's emotion mid-chapter.
function _isProsodyArtifact(attempt) {
  return attempt?.quality?.fatal === true && Number(attempt?.result?.audio?.length || 0) > 0;
}
// Not published: _effectiveProsodyTier is read by _artifactCappedTemperature and
// _resolvePocketRoute in this module and by nothing outside it. The window alias
// belonged to the same family as _recordPocketProsodyOutcome and should have
// gone with it. The two hooks that ARE published unreferenced --
// inspectPocketEmotion and inspectPocketPreload -- say in their own comments
// that they exist for diagnostics, which is what makes them deliberate.

// Called once per synthesized paragraph with whether it passed the quality
// guard cleanly. Only tier transitions are logged, not every paragraph.
function _recordProsodyOutcome(clean) {
  const change = _prosodyDrift.record(clean, _emotionMode());
  if (!change) return;
  window.Diagnostics?.log(
    change.direction === 'down' ? 'WARN' : 'INFO',
    change.direction === 'down'
      ? 'Prosody drift guard stepped down a tier'
      : 'Prosody drift guard restored a tier',
    change,
  );
}
// No window alias: _recordProsodyOutcome is called from generateChunk in this
// module and from nowhere else, so publishing it only widened the surface.

// Exposed for diagnostics and browser verification: "does narration actually
// vary by emotion" is otherwise unanswerable from outside this module, which is
// how four separate expressiveness ceilings went unnoticed at once. Read-only —
// calling it has no effect on playback.
window.inspectPocketEmotion = (text) => _detectPocketEmotion(String(text || ''));

// Reset per story/chapter so one rough chapter does not permanently flatten the
// rest of the book.
window.resetPocketProsodyDrift = () => {
  _prosodyDriftPosition = null;
  _frozenProsodyTier = null;
  _prosodyDrift.reset();
};

// ...and actually call it. This export had no callers anywhere, so a chapter
// that tripped the guard carried its demotion into every later chapter and the
// next book, which is exactly what the line above says must not happen. (The
// guard does re-escalate on its own after 20 clean paragraphs, so this was a
// slow recovery rather than a permanent one -- but "recovers eventually" is not
// what a per-chapter reset means.)
//
// Driven from position rather than from a navigation hook because there are
// five ways to change chapter (skipChapter, seekToChapter, seekToParagraph, the
// paragraph-end rollover, and a resumed story) and a hook on each is four more
// chances to miss one. playCurrentParagraph runs on every one of them.
let _prosodyDriftPosition = null;
function _syncProsodyDriftToPosition() {
  const storyKey = window.currentStory?.storyKey || window.currentStory?.title || '';
  const key = `${storyKey}::${window.currentChapterIndex || 0}`;
  if (_prosodyDriftPosition === key) return;
  const previousStory = _prosodyDriftPosition === null ? null : _prosodyDriftPosition.split('::')[0];
  _prosodyDriftPosition = key;
  // A new story starts clean. A new chapter keeps what the guard learned --
  // that is how a demotion earned in one chapter takes effect in the next --
  // and its own 20-clean-paragraph recovery stops it being permanent.
  if (previousStory !== null && previousStory !== storyKey) _prosodyDrift.reset();
  _frozenProsodyTier = null;   // re-freeze at the chapter boundary
}

function _artifactCappedTemperature(baseTemperature, emotion, retryLevel = 0) {
  // POCKET_FULL_TEMP_CAPS was previously dead: this function computed the mode
  // and then unconditionally used the balanced table, so the wider caps could
  // never apply no matter what the user selected.
  const caps = _effectiveProsodyTier() === 'full'
    ? POCKET_FULL_TEMP_CAPS
    : POCKET_BALANCED_TEMP_CAPS;
  const intended = Number(caps[emotion] || caps.neutral);
  const base = Number(baseTemperature);
  // The cap table is the per-emotion sampling temperature, not a ceiling on
  // the preset. min(preset, cap) flattened every paragraph to 0.70 whenever
  // the default balanced preset sat below every cap — which is why Expressive
  // in Settings still sounded like Neutral. A missing table entry falls back
  // to the preset; the worker still clamps to [0.5, 0.95].
  const chosen = Number.isFinite(intended)
    ? intended
    : (Number.isFinite(base) ? base : 0.82);
  // Retries step DOWN the temperature, and they now step down per level rather
  // than once. A paragraph the guard rejected was almost always sampled too hot
  // — that is what produces the repeats and the distorted tails — so a retry at
  // the same heat mostly re-rolls the dice at the same odds. By the third retry
  // this is a markedly colder, duller, but reliably intelligible read, which is
  // the right trade for a paragraph that has already failed twice.
  const retries = Math.max(0, Number(retryLevel) || 0);
  const cooled = chosen - Math.min(0.12, retries * 0.04);
  // Floor is below Kyutai's 0.3 default so retries can cool further; the old
  // 0.5 floor made every "set temperature to 0.3" request impossible.
  // Three decimals: the table moves in 0.015 steps, and toFixed(2) rounded
  // 0.295 down and 0.315 up (binary floats), so states moved unevenly.
  return Number(Math.max(0.15, Math.min(0.5, cooled)).toFixed(3));
}

// The route carries the engine it was resolved FOR, because everything
// downstream of it -- voice registration, backend calibration, the prosody
// cache tag -- is Pocket-specific and must not run for another engine. Deriving
// it again later from _resolveActiveEngine() would not be equivalent: the two
// hardcoded 'pocket' call sites this replaced proved the resolved engine and
// the engine a route was built for can disagree.
function _resolvePocketRoute(engine, voice, text, ctx = null) {
  if (engine !== 'pocket') {
    return { engine, voiceId: _normalizeVoice(engine, voice || null), baseVoice: voice || '', emotion: 'neutral', emotionInfo: null };
  }
  const baseVoice = _baseVoiceId(voice || window.userProfile?.settings?.pocketVoice || POCKET_DEFAULT_VOICE);
  // A voice id like alba_neutral used to LOCK the emotion. Every shipped voice
  // has only its neutral reference file, so the id handed to generateChunk was
  // always *_neutral and every paragraph was locked to neutral, whatever the
  // chapter plan said (the benchmark: calm/happy/sad... detected, 43 of 43
  // rendered neutral). When the caller passes the paragraph position, the plan
  // decides and a neutral file means only "the file to load". A real emotion
  // file (none ship today) still locks, as does any caller without a position.
  const assetEmotion = _emotionFromAssetVoice(voice);
  const lockedEmotion = (ctx && assetEmotion === 'neutral') ? null : assetEmotion;
  // The drift guard can force neutral even when the user has expressive on:
  // a session that is actively producing artifacts gets stability back first.
  const expressive = (window.isPocketExpressiveProsodyEnabled?.()
    ?? (window.userProfile?.settings?.expressiveProsody !== false))
    && _effectiveProsodyTier() !== 'neutral';
  // Position-aware chapter plan wins over per-chunk detection: it applies the
  // same detector with hysteresis, so every reader of this chunk (live player,
  // background cacher, re-listen) resolves the same emotion. highConfidence is
  // set because the plan has already applied its own confidence gating.
  const plannedEmotion = (!lockedEmotion && expressive) ? _planEmotionFor(ctx) : null;
  const emotionInfo = lockedEmotion ? {
    emotion: lockedEmotion,
    rawEmotion: lockedEmotion,
    score: 0,
    threshold: 0,
    confidence: 99,
    evidenceCount: 99,
    highConfidence: true,
    scores: {},
  } : plannedEmotion != null ? {
    emotion: plannedEmotion,
    rawEmotion: plannedEmotion,
    score: 0,
    threshold: 0,
    confidence: 1.5,
    evidenceCount: 2,
    highConfidence: true,
    scores: {},
  } : (expressive
       ? _detectPocketEmotion(text)
       : {
         emotion: 'neutral',
         rawEmotion: 'neutral',
         score: 0,
         threshold: 0,
         confidence: 0,
         evidenceCount: 0,
         highConfidence: false,
         scores: {},
       });
  const requestedEmotion = lockedEmotion || emotionInfo?.emotion || 'neutral';
  const emotion = _resolveEmotionForVoice(baseVoice, requestedEmotion, emotionInfo);
  const voiceId = typeof window.resolvePocketAssetVoiceId === 'function'
    ? window.resolvePocketAssetVoiceId(baseVoice, emotion)
    : `${baseVoice}_${emotion}`;
  return { engine, voiceId, baseVoice, emotion, emotionInfo };
}

function _isPocketThroughputCache() {
  return window._pocketThroughputCache === true;
}

function _buildPocketProsodyOpts(selectedVoice, overrides = {}) {
  const s = window.userProfile?.settings || {};
  const throughput       = _isPocketThroughputCache() || overrides.throughputMode === true;
  const expressive       = window.isPocketExpressiveProsodyEnabled?.() ?? (s.expressiveProsody !== false);
  // Punctuation-pause splitting is opt-in. The previous default-ON behavior
  // shattered paragraphs into many tiny chunks and dominated mobile cache time.
  // Background caching always disables it for throughput.
  const pausePunctuation = throughput ? false : (s.pausePunctuation === true);
  const pauseTags        = s.pauseTags !== false;
  const wordsMode        = s.chunkMode === 'words';
  const tuning           = _pocketTuningConfig();
  const paragraphEmotion = overrides.paragraphEmotion || _emotionFromAssetVoice(selectedVoice) || 'neutral';
  const retryLevel       = Number(overrides.retryLevel) || 0;
  const temperature      = overrides.temperature != null
    ? Number(overrides.temperature)
    : _artifactCappedTemperature(tuning.temperature, paragraphEmotion, retryLevel);
  const voiceSeed        = overrides.voiceSeed != null
    ? overrides.voiceSeed
    : (overrides.seed != null ? overrides.seed : _pocketVoiceSeed());

  return {
    expressive,
    stableProsody: true,
    paragraphEmotion,
    pausePunctuation,
    pauseTags,
    pauseProfileVersion: POCKET_PAUSE_PROFILE_VERSION,
    // Cache jobs used to shorten this to 0.15s. Mixing those takes with live
    // 0.50s pauses was a cadence jump every time playback crossed a cache miss.
    paragraphPauseSec: POCKET_PARAGRAPH_PAUSE_SEC,
    chunkMode: wordsMode ? 'words' : 'sentence',
    minWords: Number(s.chunkMinWords) || 8,
    maxWords: Number(s.chunkMaxWords) || 40,
    pronunciationOverrides: _normalizePronunciationOverridesForTts(),
    pronunciationRulesetVersion: PRONUNCIATION_RULESET_VERSION,
    emotionMode: _emotionMode(),
    temperaturePreset: tuning.presetName,
    temperature,
    lsdSteps: tuning.lsdSteps,
    artifactGuardVersion: POCKET_ARTIFACT_GUARD_VERSION,
    retryLevel,
    throughputMode: throughput,
    seed: voiceSeed,
    voiceSeed,
    // Same cap for cache and live. The 176-token cache path re-chunked
    // paragraphs, so each chunk's deterministic seed was a different take of
    // the same line. 120 is the live value; cache now matches it.
    tokenSoftCap: 120,
  };
}

// Cache discriminator for expressive prosody. Audio rendered with different
// prosody/chunking settings must not collide in IndexedDB, so we fold a compact
// tag into the cache-key voice segment. Reuses _buildPocketProsodyOpts so the tag
// is non-empty exactly when non-default opts are sent to the worker — meaning
// existing Pocket caches with all features off keep their keys and still hit.
// The tag never reaches the worker or voice resolution; it is purely
// a storage key suffix.
function _prosodyCacheTag(engine, throughputOverride = null) {
  // Kokoro renders are versioned too. This returned '' for every non-Pocket
  // engine, so a Kokoro chunk was keyed on position and voice alone and carried
  // none of the markers that say HOW it was rendered. Changing the per-inference
  // chunk cap (510 -> 192, and now 192/256 by device class) moves every seam in
  // a paragraph, and audio rendered under the old cap was being replayed as if
  // nothing had changed -- textHash catches re-segmentation of the paragraph,
  // not a change in how that paragraph is split for inference.
  if (_isStyleTts2Engine(engine)) return `#${NEURAL_CACHE_VERSIONS[engine]}`;
  if (engine !== 'pocket') return '';
  const s = window.userProfile?.settings || {};
  const wordsMode = s.chunkMode === 'words';
  const tuning = _pocketTuningConfig();
  const parts = [
    POCKET_NARRATION_CACHE_VERSION,
    POCKET_CHUNKING_VERSION,
    PRONUNCIATION_RULESET_VERSION,
    s.expressiveProsody !== false ? 'ex' : 'nex',
    `m${_emotionMode()}`,
    `tp${_pocketTemperaturePresetName()}`,
    `lsd${tuning.lsdSteps}`,
    (s.pausePunctuation === true ? 'pp' : 'np'),
    s.pauseTags !== false ? 'pt' : 'nt',
    'tok120',
    POCKET_PAUSE_PROFILE_VERSION,
    `pg${String(POCKET_PARAGRAPH_PAUSE_SEC).replace('.', '_')}`,
    POCKET_ARTIFACT_GUARD_VERSION,
    POCKET_PERFORMANCE_POLICY_VERSION,
    POCKET_BACKEND_CACHE_VERSION,
    `be${_pocketBackendRuntime.selectedBackend}`,
    `mp${_pocketBackendRuntime.precision}`,
    `ort${POCKET_ORT_VERSION}`,
    `mr${_pocketBackendRuntime.modelRevision}`,
    `gc${_pocketBackendRuntime.graphCapture ? 1 : 0}`,
    `md${_pocketBackendRuntime.mimiProvider || 'wasm-threaded'}`,
    // How the paragraph was actually rendered. Without these, INT8- and
    // FP16-vocoded paragraphs (or block-4 and per-frame ones) shared one key
    // and alternated through a chapter as audible grain and timbre changes.
    `mm${_pocketBackendRuntime.mimiPrecision || 'int8'}`,
    `dp${_pocketBackendRuntime.decodePath || 'frame'}`,
    // The tier that was actually applied, not the one requested.
    `et${_effectiveProsodyTier()}`,
    `sg${_pocketBackendRuntime.gpuSyncGroupBlocks || 1}`,
    POCKET_CALIBRATION_VERSION,
    POCKET_ACCELERATION_VERSION,
    `wt${_pocketBackendRuntime.threadCount || 1}`,
    `vs${_hashCachePart(_pocketVoiceSeed())}`,
    wordsMode ? `w${Number(s.chunkMinWords) || 8}-${Number(s.chunkMaxWords) || 40}` : 'sent',
    `pr${_pronunciationOverrideHash()}`,
  ];
  return '#' + parts.join('-');
}
window._prosodyCacheTag = _prosodyCacheTag;

// Cache-key tags. Cache and live now share one render (same token cap, pause,
// seed, LSD), so there is a single current tag. The throughputOverride
// argument is kept so older callers do not throw; it no longer changes the key.
function _prosodyCacheTagVariants(engine) {
  if (_isStyleTts2Engine(engine)) return [_prosodyCacheTag(engine)];
  if (engine !== 'pocket') return [''];
  return [_prosodyCacheTag(engine)];
}
window._prosodyCacheTagVariants = _prosodyCacheTagVariants;

window.getPocketTtsRuntimeConfig = function getPocketTtsRuntimeConfig() {
  const s = window.userProfile?.settings || {};
  const tuning = _pocketTuningConfig();
  const selectedCalibration = _pocketBackendRuntime.calibration?.[_pocketBackendRuntime.selectedBackend];
  return {
    engine: s.voiceEngine || 'pocket',
    speed: Number(s.speed || 1),
    cacheVersion: POCKET_NARRATION_CACHE_VERSION,
    chunkingVersion: POCKET_CHUNKING_VERSION,
    pronunciationRulesetVersion: PRONUNCIATION_RULESET_VERSION,
    pronunciationOverrideCount: _normalizePronunciationOverridesForTts().length,
    builtInPronunciationRuleCount: typeof window.getBuiltInPronunciationRuleCount === 'function'
      ? window.getBuiltInPronunciationRuleCount()
      : null,
    emotionMode: _emotionMode(),
    expressiveProsody: s.expressiveProsody !== false,
    temperaturePreset: tuning.presetName,
    temperature: tuning.temperature,
    artifactGuardVersion: POCKET_ARTIFACT_GUARD_VERSION,
    performancePolicyVersion: POCKET_PERFORMANCE_POLICY_VERSION,
    pauseProfileVersion: POCKET_PAUSE_PROFILE_VERSION,
    paragraphPauseSec: POCKET_PARAGRAPH_PAUSE_SEC,
    lsdSteps: tuning.lsdSteps,
    pausePunctuation: s.pausePunctuation === true,
    pauseTags: s.pauseTags !== false,
    pocketVoice: _baseVoiceId(s.pocketVoice || POCKET_DEFAULT_VOICE),
    backendPreference: normalizePocketBackend(s.pocketBackend),
    selectedBackend: _pocketBackendRuntime.selectedBackend,
    modelPrecision: _pocketBackendRuntime.precision,
    modelRevision: _pocketBackendRuntime.modelRevision,
    ortVersion: POCKET_ORT_VERSION,
    calibrationVersion: POCKET_CALIBRATION_VERSION,
    accelerationVersion: POCKET_ACCELERATION_VERSION,
    wasmThreadCount: _pocketBackendRuntime.threadCount || 1,
    // Which WASM runtime the worker actually resolved, and whether cross-origin
    // isolation really took. Both were already measured and neither was visible
    // anywhere, so a device on the heavy fallback path looked identical to one
    // on the lean path -- and the difference (stock ORT reading .onnx protobuf
    // vs the minimal relaxed-SIMD build reading .ort) is a large slice of peak
    // startup memory on a constrained iPhone. Read-only: nothing branches on
    // these, they are reported.
    ortWasmRuntimeFlavor: _pocketBackendRuntime.ortWasmRuntimeFlavor || 'unreported',
    relaxedSimdSupported: _pocketBackendRuntime.relaxedSimdSupported ?? null,
    ortFormatModels: _pocketBackendRuntime.ortFormatModels ?? null,
    crossOriginIsolated: window.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    gpuResidentStateBytes: _pocketBackendRuntime.gpuResidentStateBytes,
    operatorFallbackCount: _pocketBackendRuntime.operatorFallbackCount ?? null,
    graphCapture: _pocketBackendRuntime.graphCapture === true,
    mimiProvider: _pocketBackendRuntime.mimiProvider || 'wasm-threaded',
    mimiFidelitySnrDb: _pocketBackendRuntime.mimiFidelitySnrDb ?? null,
    mimiFidelityControlDb: _pocketBackendRuntime.mimiFidelityControlDb ?? null,
    gpuSyncGroupBlocks: Number(_pocketBackendRuntime.gpuSyncGroupBlocks || 1),
    medianMs: selectedCalibration?.medianMs ?? null,
    p95Ms: selectedCalibration?.p95Ms ?? null,
    backendRejectionReason: _pocketBackendRuntime.rejectionReason || '',
  };
};

export function resolveVoiceWithSentiment(engine, voice, text, ctx = null) {
  // Kokoro carries no per-emotion voice variants, so there is nothing to route:
  // the requested voice is the voice.
  if (_isStyleTts2Engine(engine)) return window.resolveVoiceForEngine(engine, voice);
  if (engine !== 'pocket') return _normalizeVoice(engine, voice || null);
  return _resolvePocketRoute(engine, voice, text, ctx).voiceId;
}
window.resolveVoiceWithSentiment = resolveVoiceWithSentiment;

// Narration engine selection is NOT re-published here.
//
// Four wrappers used to sit at this point -- resolveNarrationEngineChoice,
// describeNarrationEngineChoice, getNarrationEngineOverride and
// setNarrationEngineOverride -- under a comment saying engine_utils
// feature-detects them rather than importing. It stopped doing that when the
// engine decision moved into the shell: engine_utils and settings_manager both
// import selectNarrationEngine from the policy directly, precisely so the
// answer does not depend on whether this lazy-loaded module has arrived. That
// left all four unreferenced, and a fifth path to the same decision is exactly
// what made "which engine is running" ambiguous in the first place.

window.KOKORO_VOICES = KOKORO_VOICES;
window.KOKORO_DEFAULT_VOICE = KOKORO_DEFAULT_VOICE;
window.isKokoroVoice = isKokoroVoice;

// Which voice id to hand the worker for the engine that is actually running.
// A Pocket voice id means nothing to Kokoro and vice versa, so a stored voice
// from the other engine must not leak across.
window.voicesForEngine = voicesForEngine;

window.resolveVoiceForEngine = function resolveVoiceForEngine(engine, voice) {
  const allowed = voicesForEngine(engine);
  if (!allowed.length) return voice;          // Pocket validates its own packs.
  const requested = String(voice || '').toLowerCase().trim();
  if (allowed.some((v) => v.id === requested)) return requested;
  const settings = window.userProfile?.settings || {};
  const saved = String(settings.kokoroVoice || '')
    .toLowerCase().trim();
  // The saved voice is this reader's own earlier pick for the target engine, so
  // it is the right answer for an empty or unrecognisable request. It is the
  // WRONG answer when they have just deliberately chosen a specific narrator
  // and a tier step-down is carrying that choice across: asking for George and
  // being read to by af_bella is the app plainly contradicting the control the
  // reader just used. Honour the gender they picked; fall back to the saved
  // voice whenever it does not conflict, or nothing is known.
  const wanted = voiceGender(requested);
  if (wanted && voiceGender(saved) !== wanted) return coerceVoiceForEngine(engine, requested);
  return coerceVoiceForEngine(engine, saved);
};


// The narration worker pool is sized by recommendedPocketCacheWorkerCount()
// alone (see _recommendedPocketCacheWorkers below), which weighs platform,
// memory, isolation, battery and thermal state. The HARD_CAP / MANUAL_CAP /
// DEFAULT_MAX constants and the _getMaxWorkers() that read them lived here
// until that policy took over, and were left behind with no callers -- while
// the comment above them still claimed maxWorkers was "read dynamically from
// userProfile.settings at engine load time", which is what made the dead
// Settings override look wired. settings.maxWorkers now reaches the pool for
// real, as a ceiling passed to the policy.

// ── GPU vendor detection ─────────────────────────────────────────────────────
let _gpuVendor = 'unknown';
async function _detectGpuVendor() {
  // Fast WebGL path (works without user gesture)
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (gl) {
      // Try the modern RENDERER parameter first (Firefox-friendly, no deprecation warning)
      let renderer = '';
      let vendor = '';
      try {
        renderer = gl.getParameter(gl.RENDERER) || '';
        vendor = gl.getParameter(gl.VENDOR) || '';
      } catch(e) {}
      // If modern params give generic results, try the deprecated extension as fallback
      // Skip in Firefox — it logs a deprecation warning for WEBGL_debug_renderer_info
      const _isFirefox = navigator.userAgent.includes('Firefox');
      if (!_isFirefox && (!renderer || renderer === 'WebKit WebGL' || renderer.toLowerCase().includes('angle'))) {
        try {
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          if (ext) {
            renderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || renderer;
            vendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || vendor;
          }
        } catch(e) {}
      }
      const combined = (renderer + ' ' + vendor).toLowerCase();
      if (combined.includes('nvidia'))    _gpuVendor = 'nvidia';
      else if (combined.includes('amd') || combined.includes('radeon') || combined.includes('rx ')) _gpuVendor = 'amd';
      else if (combined.includes('intel')) _gpuVendor = 'intel';
      else if (combined.includes('apple')) _gpuVendor = 'apple';
      else if (combined.includes('qualcomm') || combined.includes('adreno')) _gpuVendor = 'qualcomm';
      else if (combined.includes('arm') || combined.includes('mali'))  _gpuVendor = 'arm';
      else if (combined.includes('imagination') || combined.includes('powervr')) _gpuVendor = 'imagination';
      else _gpuVendor = combined.split(' ')[0] || 'unknown';
      if (window.Diagnostics) window.Diagnostics.log('INFO', 'GPU vendor detected via WebGL', { renderer, vendor, resolved: _gpuVendor });
    }
  } catch(e) {}

  // If WebGL gave nothing, try WebGPU adapter info
  if (_gpuVendor === 'unknown' && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        let info = { vendor: '', architecture: '' };
        if (adapter.requestAdapterInfo)  { try { info = await adapter.requestAdapterInfo(); } catch(e){} }
        else if (adapter.info)            { info = adapter.info; }
        const v = (info.vendor + ' ' + info.architecture).toLowerCase();
        if (v.includes('nvidia'))   _gpuVendor = 'nvidia';
        else if (v.includes('amd')) _gpuVendor = 'amd';
        else if (v.includes('intel')) _gpuVendor = 'intel';
        else if (v.includes('apple')) _gpuVendor = 'apple';
        if (window.Diagnostics) window.Diagnostics.log('INFO', 'GPU vendor refined via WebGPU', { info, resolved: _gpuVendor });
      }
    } catch(e) {}
  }

  window._gpuVendor = _gpuVendor;
  const detectedGpuEl = document.getElementById('detected-gpu');
  if (detectedGpuEl && _gpuVendor && _gpuVendor !== 'unknown') {
    detectedGpuEl.textContent = _gpuVendor;
  }
  if (typeof window.refreshPerfPanel === 'function') {
    try { window.refreshPerfPanel(); } catch(_) {}
  }
  return _gpuVendor;
}

let ttsWorkers = [];
let ttsQueue = {};
let ttsMsgId = 0;
let _engineReadyResolve = null;
let _engineReadyPromise = null;
let loadedVoiceEngine = null;
let _pocketBackendPlanPromise = null;
// The adapter identity keys the stored calibration. A probe can fail while the
// GPU is busy, and before this a failure reported no identity at all -- so the
// key became `unknown-adapter`, the calibration for this machine stopped being
// found, and the plan fell back to the first-run setup recommendation.
//
// Persisted, not session-scoped. A module variable starts empty on every load,
// and an engine switch can take a ?tts_fast=1 isolation navigation -- so the
// first probe of the new document is both the likeliest to find the GPU busy
// and the one with no remembered identity to fall back on, which put the lookup
// straight back on `unknown-adapter`. The adapter is a property of the machine,
// so it outlives the document.
const POCKET_ADAPTER_IDENTITY_KEY = 'pr_pocket_adapter_identity_v1';
function _readStoredAdapterIdentity() {
  try { return localStorage.getItem(POCKET_ADAPTER_IDENTITY_KEY) || ''; } catch (_) { return ''; }
}
function _rememberAdapterIdentity(identity) {
  const value = String(identity || '');
  if (!value || value === _lastKnownAdapterIdentity) return;
  _lastKnownAdapterIdentity = value;
  try { localStorage.setItem(POCKET_ADAPTER_IDENTITY_KEY, value); } catch (_) {}
}
let _lastKnownAdapterIdentity = _readStoredAdapterIdentity();
let _pocketBackendOptimizationPromise = null;
// Settling, not just forgetting. Clearing the variable above leaves any awaiter
// hanging on a promise that can no longer resolve, because the worker whose
// message would have resolved it has been terminated.
let _pocketBackendOptimizationAbort = null;
// Bumped by every abort. The attempt carries the value it started with and
// checks it after each await, so an attempt whose engine was reset mid-load
// stops instead of continuing on to post a message to a terminated worker and
// wait out the 20-minute timeout.
let _pocketBackendOptimizationGeneration = 0;

const POCKET_OPTIMIZATION_ABORTED = 'pocket-backend-optimization-aborted';

function _pocketOptimizationAbortError(reason) {
  const error = new Error(reason || 'The narration engine was reset.');
  error.code = POCKET_OPTIMIZATION_ABORTED;
  return error;
}

function _abortPocketBackendOptimization(reason) {
  const abort = _pocketBackendOptimizationAbort;
  _pocketBackendOptimizationAbort = null;
  _pocketBackendOptimizationPromise = null;
  _pocketBackendOptimizationGeneration += 1;
  if (typeof abort === 'function') {
    try { abort(reason || 'The narration engine was reset.'); } catch (_) {}
  }
}
let _pocketBackendContext = null;
let _pocketCalibration = null;
let _pocketGpuFailureCount = 0;
const _pocketBackendRuntime = {
  preference: 'auto',
  selectedBackend: 'wasm',
  precision: 'int8',
  ortVersion: POCKET_ORT_VERSION,
  modelRevision: POCKET_WASM_MODEL_REVISION,
  calibrationVersion: POCKET_CALIBRATION_VERSION,
  gpuResidentStateBytes: 0,
  rejectionReason: '',
  calibration: null,
  threadCount: 1,
  wasmReferenceRtf: null,
  graphCapture: false,
  mimiProvider: 'wasm-threaded',
  gpuSyncGroupBlocks: 1,
  cacheWorkerCount: 1,
};
window._pocketBackendRuntime = _pocketBackendRuntime;

async function _recommendedPocketCacheWorkers(plan = _pocketBackendRuntime) {
  let battery = null;
  if (window._pocketThroughputCache === true && typeof navigator.getBattery === 'function') {
    try {
      battery = await Promise.race([
        navigator.getBattery(),
        new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
      ]);
    } catch (_) {}
  }
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const settings = window.userProfile?.settings || {};
  return recommendedPocketCacheWorkerCount({
    // The Settings override, as a ceiling. Nothing read settings.maxWorkers on
    // this path before, so the control and its "may cause audio glitches"
    // warning described an effect that could not happen.
    userMaxWorkers: settings.enableManualWorkers ? Number(settings.maxWorkers) : NaN,
    throughputMode: window._pocketThroughputCache === true,
    backend: plan?.selectedBackend || _pocketBackendRuntime.selectedBackend,
    platform: _pocketDeviceCapability?.platform || detectMobilePlatform(navigator.userAgent || ''),
    userAgent: navigator.userAgent || '',
    constrained: _pocketDeviceCapability?.constrained !== false,
    crossOriginIsolated: window.crossOriginIsolated === true,
    deviceMemory: Number(navigator.deviceMemory || 0),
    hardwareConcurrency: Number(navigator.hardwareConcurrency || 0),
    wasmThreads: Number(plan?.threadCount || _pocketBackendRuntime.threadCount || 1),
    saveData: connection?.saveData === true,
    lowMemoryMode: window.userProfile?.settings?.lowMemoryMode === true,
    lowBattery: window._isLowBattery?.() === true,
    batteryLevel: battery ? Number(battery.level) : NaN,
    batteryCharging: battery?.charging,
  });
}
// Not published: the pool size is decided here and read by _loadPocketEngine.
// The window alias had no callers.

async function _preparePocketBackendPlan(force = false) {
  if (_pocketBackendPlanPromise && !force) return _pocketBackendPlanPromise;
  _pocketBackendPlanPromise = (async () => {
    const settings = window.userProfile?.settings || {};
    const preference = readPocketDeviceBackendPreference(localStorage);
    delete settings.pocketBackend;
    const deviceSetup = readPocketDeviceSetup(localStorage);
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const userAgent = navigator.userAgent || '';
    const mobile = isMobileLikePlatform(userAgent);
    const platform = detectMobilePlatform(userAgent);
    const stickyContext = {
      browserMajor: browserMajorVersion(userAgent),
      isolated: window.crossOriginIsolated === true,
      platform,
      userAgent,
    };
    const stickyDemotion = readWebGpuDemotion(localStorage, stickyContext);
    const threadOptions = {
      crossOriginIsolated: window.crossOriginIsolated === true,
      hardwareConcurrency: Number(navigator.hardwareConcurrency || 0),
      mobile,
      platform,
      userAgent,
      saveData: !!connection?.saveData,
      memoryGb: Number(navigator.deviceMemory || 0),
      lowMemoryMode: !!settings.lowMemoryMode,
      demotedFromWebGpu: stickyDemotion?.demotedFromWebGpu === true,
    };
    let eligibility = await probePocketWebGpuEligibility({
      lowMemoryMode: !!settings.lowMemoryMode,
      saveData: !!connection?.saveData,
      mobile,
      platform,
      userAgent,
      hardwareConcurrency: threadOptions.hardwareConcurrency,
      memoryGb: threadOptions.memoryGb,
      crossOriginIsolated: threadOptions.crossOriginIsolated,
      demotedFromWebGpu: threadOptions.demotedFromWebGpu,
      demotionReason: stickyDemotion?.reason || '',
      // Mobile optimistic WebGPU auto-start is off; Pixel / Android auto uses
      // threaded WASM (x4 on flagships). Settings → WebGPU still opts in.
      optimisticAuto: preference === 'auto',
      // Explicit Settings choice still forces the full WebGPU path.
      allowMobileWebGpu: preference === 'webgpu',
    });
    // HEAD probe whenever WebGPU is in play so a missing bundle downgrades
    // cleanly before any download starts.
    const shouldProbeBundle = eligibility.eligible && preference !== 'wasm';
    if (shouldProbeBundle) {
      const proxyBase = window.PR_PROXY_BASE || window.POCKET_READER_CONFIG?.proxyBase || 'https://pocket-reader-proxy.alpharius67.workers.dev';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch(`${proxyBase}/models/Pocket%20TTS%20Onnx/${encodeURIComponent(POCKET_WEBGPU_BUNDLE)}/bundle.json`, {
          method: 'HEAD', signal: controller.signal,
        });
        if (!response.ok) eligibility = { ...eligibility, eligible: false, reason: `WebGPU model assets are unavailable (HTTP ${response.status}).` };
      } catch (error) {
        eligibility = { ...eligibility, eligible: false, reason: `WebGPU model assets could not be verified: ${error?.message || error}` };
      } finally {
        clearTimeout(timer);
      }
    }
    if (eligibility.adapterIdentity) _rememberAdapterIdentity(eligibility.adapterIdentity);
    _pocketBackendContext = {
      adapterIdentity: eligibility.adapterIdentity || _lastKnownAdapterIdentity || 'unknown-adapter',
      browserMajor: stickyContext.browserMajor,
      isolated: stickyContext.isolated,
      platform,
      userAgent,
    };
    _pocketCalibration = readPocketCalibration(localStorage, _pocketBackendContext);
    // Retire records the retired never-WebGPU-on-mobile policy force-wrote:
    // they were policy artifacts, not measurements, and would otherwise pin
    // existing devices to WASM forever under the new default.
    if (_pocketCalibration?.rejectionReason === 'Mobile auto defaults to threaded WASM.') {
      _pocketCalibration = null;
      try { localStorage.removeItem(calibrationStorageKey(_pocketBackendContext)); } catch (_) {}
    }
    if (stickyDemotion?.demotedFromWebGpu && _pocketCalibration?.selectedBackend === 'webgpu') {
      _pocketCalibration = {
        ..._pocketCalibration,
        selectedBackend: 'wasm',
        optimistic: false,
        demotedFromWebGpu: true,
        rejectionReason: stickyDemotion.reason || _pocketCalibration.rejectionReason || '',
      };
      writePocketCalibration(localStorage, _pocketBackendContext, _pocketCalibration);
    }
    // On mobile, always take the isolation-aware recommendation. Stale
    // calibration records with threadCount:1 previously forced single-thread
    // WASM even inside a healthy ?tts_fast=1 session.
    const recommendedThreads = recommendedWasmThreadCount(threadOptions);
    const calibratedThreads = Number(_pocketCalibration?.threadCount) || 0;
    const setupThreads = Number(deviceSetup?.wasmThreads) || 0;
    const allowedThreads = wasmThreadCandidates(threadOptions);
    const setupApplies = allowedThreads.includes(setupThreads);
    const threadCount = setupApplies
      ? setupThreads
      : (mobile ? recommendedThreads : (calibratedThreads >= 2 ? calibratedThreads : recommendedThreads));
    // Parity demotion must compare WebGPU against this device's REAL WASM
    // speed, never the modeled estimate: field data (2026-07-16) showed the
    // Pixel-anchored model runs 2.7x optimistic on mid-range phones, which
    // would demote a genuinely faster GPU backend. With no measurement the
    // worker falls back to the absolute real-time limit instead.
    const measuredWasmRtf = Number(_pocketCalibration?.measuredWasmRtf);
    const wasmReferenceRtf = Number.isFinite(measuredWasmRtf) && measuredWasmRtf > 0
      ? measuredWasmRtf
      : null;
    const calibratedGpu = _pocketCalibration?.selectedBackend === 'webgpu';

    // "Not right now" is not "not this device". The probe re-runs on every
    // engine reset, and requesting an adapter or a 16 MB buffer can fail while
    // the session being torn down still holds the GPU. Without this, that one
    // moment demoted a calibrated WebGPU device to WASM for the rest of the
    // session, silently, and only a manual re-optimisation brought it back.
    //
    // Only transient failures are forgiven, and only for a device that has
    // already PROVEN WebGPU by storing a calibration for it. A recorded
    // demotion still wins below, and every durable reason still demotes.
    if (!eligibility.eligible && eligibility.transient === true
        && calibratedGpu && !stickyDemotion?.demotedFromWebGpu) {
      window.Diagnostics?.log('INFO', 'Retained calibrated WebGPU across a transient probe failure', {
        reason: eligibility.reason,
        adapterIdentity: _pocketBackendContext.adapterIdentity,
      });
      eligibility = { ...eligibility, eligible: true, reason: '', retainedAfterTransientFailure: true };
    }

    let selectedBackend = 'wasm';
    let rejectionReason = eligibility.reason || '';
    if (stickyDemotion?.demotedFromWebGpu) {
      selectedBackend = 'wasm';
      rejectionReason = stickyDemotion.reason || rejectionReason || 'WebGPU was demoted on this device.';
    } else if (preference === 'webgpu' && eligibility.eligible && calibratedGpu) {
      selectedBackend = 'webgpu';
    } else if (preference === 'auto' && eligibility.eligible && _pocketCalibration) {
      selectedBackend = _pocketCalibration.selectedBackend;
    } else if (preference === 'auto' && deviceSetup) {
      selectedBackend = deviceSetup.recommendedBackend === 'webgpu' && eligibility.eligible ? 'webgpu' : 'wasm';
      if (selectedBackend === 'webgpu') {
        _pocketCalibration = buildOptimisticWebGpuCalibration({ threadCount });
        _pocketCalibration.setupQualified = true;
        writePocketCalibration(localStorage, _pocketBackendContext, _pocketCalibration);
        rejectionReason = '';
      } else if (!rejectionReason) {
        rejectionReason = deviceSetup.reason || 'This device setup selected threaded WASM.';
      }
    } else if (shouldPreferOptimisticWebGpu({
      preference,
      eligible: eligibility.eligible,
      calibration: _pocketCalibration,
      demotedFromWebGpu: false,
      ...threadOptions,
    })) {
      selectedBackend = 'webgpu';
      _pocketCalibration = buildOptimisticWebGpuCalibration({ threadCount });
      writePocketCalibration(localStorage, _pocketBackendContext, _pocketCalibration);
      rejectionReason = '';
    } else if (preference === 'webgpu' && !calibratedGpu && !rejectionReason) {
      rejectionReason = 'WebGPU must pass optimization on this device before manual selection.';
    }
    // The reported symptom was "it dropped to WASM for an unknown reason".
    // A downgrade away from a calibrated WebGPU device is now always on the
    // record, with the reason that caused it.
    if (calibratedGpu && selectedBackend !== 'webgpu') {
      window.Diagnostics?.log('WARN', 'Pocket backend fell back to WASM on a WebGPU-calibrated device', {
        reason: rejectionReason || eligibility.reason || 'unknown',
        transientProbeFailure: eligibility.transient === true,
        demoted: stickyDemotion?.demotedFromWebGpu === true,
        preference,
      });
    }
    Object.assign(_pocketBackendRuntime, {
      preference,
      selectedBackend,
      precision: selectedBackend === 'webgpu' ? 'fp16' : 'int8',
      modelRevision: selectedBackend === 'webgpu' ? POCKET_WEBGPU_MODEL_REVISION : POCKET_WASM_MODEL_REVISION,
      gpuResidentStateBytes: selectedBackend === 'webgpu' ? POCKET_GPU_RESIDENT_STATE_BYTES : 0,
      rejectionReason,
      eligibility: { ...eligibility, adapter: undefined },
      calibration: _pocketCalibration,
      threadCount,
      wasmReferenceRtf,
      demotedFromWebGpu: stickyDemotion?.demotedFromWebGpu === true,
      graphCapture: selectedBackend === 'webgpu' && _pocketCalibration?.graphCapture === true,
      mimiProvider: selectedBackend === 'webgpu' ? (_pocketCalibration?.mimiProvider || 'wasm-threaded') : 'wasm-threaded',
      gpuSyncGroupBlocks: selectedBackend === 'webgpu' ? Number(_pocketCalibration?.gpuSyncGroupBlocks || 4) : 1,
    });
    return { preference, selectedBackend, eligibility, calibration: _pocketCalibration, context: _pocketBackendContext, threadCount };
  })();
  return _pocketBackendPlanPromise;
}
// Kick off GPU detection immediately on module load (async, non-blocking)
const _gpuDetectionPromise = _detectGpuVendor();

// Recover from a Pocket worker that dies AFTER it became ready — an uncaught
// worker error, a WASM abort(), or the browser terminating the worker under
// memory pressure. Web Worker onerror is otherwise a no-op once ready, so the
// in-flight generation promise never settled and the caller (cache loop or live
// playback) hung until the 600s worker timeout; with Pocket capped to one
// worker, every subsequent paragraph then dispatched to the same dead worker
// and hung too. Reject pending synthesis so callers fail fast (the cache loop's
// error path re-queues and retries), then reset engine state so the next
// generateChunk rebuilds the worker pool from scratch.
let _pocketCrashRecoveryCount = 0;
function _recoverFromPocketWorkerCrash(workerObj, reason) {
  if (workerObj && workerObj._crashHandled) return;
  if (workerObj) workerObj._crashHandled = true;
  _pocketCrashRecoveryCount++;
  console.error('[PocketTTS] Narration worker crashed after ready — recovering:', reason);
  window.Diagnostics?.log('ERROR', 'Pocket worker crashed after ready', {
    reason: String(reason || 'unknown'),
    recoveryCount: _pocketCrashRecoveryCount,
  });
  ttsWorkers.forEach((w) => { try { w?.worker?.terminate(); } catch (_) {} });
  ttsWorkers = [];
  Object.values(ttsQueue).forEach((entry) => {
    try { entry.reject(new Error('Narration worker crashed; retrying.')); } catch (_) {}
  });
  ttsQueue = {};
  _resetPocketVoiceRegistry();
  _abortPocketBackendOptimization('The narration engine was reset.');
  _setNeuralState('idle');
  loadedVoiceEngine = null;
}

// An engine that has already run on this page and fails to come back (after a
// recycle, an idle release or a backend reset) is almost always a transient:
// memory not yet reclaimed, a dropped fetch. Stepping straight down the ladder
// then swapped the narrator mid-chapter. It gets two more attempts, with
// backoff, before the step-down -- which still happens, because silence is
// worse than a different voice. A FIRST load that fails steps down at once, as
// before: that is a device that cannot run the engine.
const POCKET_RELOAD_BACKOFF_MS = Object.freeze([2000, 6000]);
const _enginesLoadedThisPage = new Set();
let _pocketReloadRetryPromise = null;

async function _loadPocketEngine() {
  if (_pocketReloadRetryPromise) return _pocketReloadRetryPromise;
  const engine = _resolveActiveEngine();
  const isReload = _enginesLoadedThisPage.has(engine);
  const first = await _loadPocketEngineOnce({ suppressDegrade: isReload });
  if (first) {
    _enginesLoadedThisPage.add(engine);
    return true;
  }
  if (!isReload || neuralState !== 'failed') return first;
  // Everyone who waited on the load that just failed arrives here together.
  // One of them retries; the rest wait on that retry.
  if (_pocketReloadRetryPromise) return _pocketReloadRetryPromise;
  _pocketReloadRetryPromise = (async () => {
    for (let attempt = 0; attempt < POCKET_RELOAD_BACKOFF_MS.length; attempt += 1) {
      window.Diagnostics?.log('WARN', 'Narration engine reload failed; retrying before stepping down', {
        engine, attempt: attempt + 1, backoffMs: POCKET_RELOAD_BACKOFF_MS[attempt],
      });
      await new Promise((resolve) => setTimeout(resolve, POCKET_RELOAD_BACKOFF_MS[attempt]));
      const last = attempt === POCKET_RELOAD_BACKOFF_MS.length - 1;
      if (await _loadPocketEngineOnce({ suppressDegrade: !last })) return true;
    }
    return false;
  })();
  try {
    return await _pocketReloadRetryPromise;
  } finally {
    _pocketReloadRetryPromise = null;
  }
}

async function _loadPocketEngineOnce(options = {}) {
  const initializationStartedAt = performance.now();
  // A reset clears state at once and then waits for the terminated worker's heap
  // to go (see _resetPocketEngineForBackend). Wait for that before allocating.
  //
  // This is the ONLY await before the state reads 'loading'. Field report,
  // iPhone 16, 2026-11-30: a skip during a worker recycle left the cache loop
  // and playback both waiting here. Each woke, saw 'idle' and awaited again
  // before marking the load, so each built a worker: two full model sets at
  // once, and narration fell to the device voice.
  while (_pocketResetPromise) { try { await _pocketResetPromise; } catch (_) {} }
  const engine = _resolveActiveEngine();
  const settings = window.userProfile?.settings || {};
  // Both neural engines load through this path. They speak the same worker
  // protocol, so everything below is shared; only the script URL and the voice
  // namespace differ.
  if (engine !== 'pocket' && !_isStyleTts2Engine(engine)) return false;

  if (loadedVoiceEngine !== engine) {
    console.log(`[AudioCore] Voice engine changed from ${loadedVoiceEngine} to ${engine}. Terminating active workers.`);
    ttsWorkers.forEach(w => {
      if (w && w.worker) w.worker.terminate();
    });
    ttsWorkers = [];
    // Reject all pending synthesis promises so callers don't hang for 600s
    Object.values(ttsQueue).forEach(entry => {
      try { entry.reject(new Error('TTS engine reloaded')); } catch(_) {}
    });
    ttsQueue = {};
    _resetPocketVoiceRegistry();
    _setNeuralState('idle');
    loadedVoiceEngine = null;
  }

  if (neuralState === 'ready') return true;
  if (neuralState === 'loading') {
    await _engineReadyPromise;
    return neuralState === 'ready';
  }

  loadedVoiceEngine = engine;
  _setNeuralState('loading');
  try { localStorage.setItem(POCKET_TTS_INIT_PENDING_KEY, String(Date.now())); } catch (_) {}
  if (engine === 'pocket') _beginPocketLoad();
  window._pocketLoadTelemetry = { progress: 0, lastProgressAt: Date.now(), loadedBytes: 0, totalBytes: 0, asset: null };
  _engineReadyPromise = new Promise(resolve => {
    _engineReadyResolve = resolve;
  });

  _setPlayBtnLoading(true);

  // Ensure any corrupted AI caches are wiped before the engine tries to load
  await _clearCorruptedCacheOnce();

  const _setStatus = (msg) => ui.status(msg);
  const _setProgressFill = (pct) => ui.progress(pct);
  _setProgressFill(1);
  // Ensure GPU detection has finished before reporting hardware details.
  await _gpuDetectionPromise;
  // Kokoro has one WASM graph and no WebGPU variant, so the Pocket backend
  // planner (eligibility probes, calibration, GPU demotion bookkeeping) has
  // nothing to decide and running it would only spend time and write
  // calibration state that does not describe this engine.
  // threadCount was a hardcoded 1 here, which nothing read -- the StyleTTS2
  // workers answered with their own Math.min(2, cores) and ignored the init
  // message. Now that they take it, this stub has to carry a real number or a
  // Pixel would go from 2 threads to 1.
  //
  // recommendedWasmThreadCount is a pure function of the device signals, so
  // calling it does not reintroduce any of what the note below avoids: the
  // eligibility probe, the calibration read/write and the demotion bookkeeping
  // all live in _preparePocketBackendPlan and stay skipped.
  const styleTts2Connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const backendPlan = _isStyleTts2Engine(engine)
    ? {
      preference: 'wasm',
      selectedBackend: 'wasm',
      threadCount: _styleTts2ThreadCount(recommendedWasmThreadCount({
        crossOriginIsolated: window.crossOriginIsolated === true,
        hardwareConcurrency: Number(navigator.hardwareConcurrency || 0),
        mobile: isMobileLikePlatform(navigator.userAgent || ''),
        platform: detectMobilePlatform(navigator.userAgent || ''),
        userAgent: navigator.userAgent || '',
        memoryGb: Number(navigator.deviceMemory || 0),
        saveData: styleTts2Connection?.saveData === true,
        lowMemoryMode: settings.lowMemoryMode === true,
      }), settings),
      eligibility: { eligible: false },
    }
    : await _preparePocketBackendPlan();
  // Publish it. _preparePocketBackendPlan does this for Pocket via Object.assign,
  // and skipping the planner for StyleTTS2 skipped the publication too -- so the
  // runtime object kept threadCount: 1 from its own declaration while the worker
  // ran on two or four. Everything user-facing reads the runtime object.
  if (_isStyleTts2Engine(engine)) {
    Object.assign(_pocketBackendRuntime, {
      preference: backendPlan.preference,
      selectedBackend: backendPlan.selectedBackend,
      threadCount: backendPlan.threadCount,
      precision: 'int8',
      gpuResidentStateBytes: 0,
      graphCapture: false,
      mimiProvider: 'wasm-threaded',
      gpuSyncGroupBlocks: 1,
      rejectionReason: '',
    });
  }
  const vendor = _gpuVendor || 'unknown';
  // A second complete inference worker is allowed only for positively
  // high-memory desktop cache jobs. The shared policy keeps every mobile,
  // saver, low-battery, WebGPU, and non-isolated session on one worker.
  let nWorkers = await _recommendedPocketCacheWorkers(backendPlan);
  _pocketBackendRuntime.cacheWorkerCount = nWorkers;

  const ENGINE_LOAD_LABELS = { kokoro: 'Kokoro TTS', pocket: 'Pocket TTS' };
  let engineLabel = ENGINE_LOAD_LABELS[engine] || 'Pocket TTS';
  _setStatus(`Loading ${engineLabel} (${backendPlan.selectedBackend === 'webgpu' ? 'WebGPU FP16' : 'threaded WASM'})...`);

  let engineLoadTimerId = null;
  try {
    let workersReady = 0;
    let workerFailed = 0;

    const spawnWorker = (i) => {
      return new Promise((resolveSpawn) => {
        // A fixed absolute, versioned URL is essential for installed PWAs: a
        // timestamp cache-buster misses the app-shell cache and a relative URL
        // resolves consistently from every static-app route.
        const WORKER_SCRIPTS = {
          kokoro: 'assets/js/kokoro_worker.js?v=kokoro-v62',
          pocket: 'assets/js/pocket_worker.js?v=pocket-worker-v149',
        };
        const workerScript = new URL(
          WORKER_SCRIPTS[engine] || WORKER_SCRIPTS.pocket, document.baseURI,
        ).href;
        const worker = new Worker(workerScript, { type: 'module' });
        const workerObj = { id: i, worker: worker, activeTasks: 0, ready: false };
        ttsWorkers.push(workerObj);

        let resolved = false;
        const done = (success) => {
          if (!resolved) {
            resolved = true;
            // Whatever settled this spawn, the startup watchdog is finished --
            // leaving it armed would terminate a worker that just went ready.
            clearStartupWatchdog();
            resolveSpawn(success);
          }
        };

        // Silence watchdog for worker startup.
        //
        // This used to be a one-shot 45s timer cleared by the first message of
        // ANY kind -- and pocket_worker.js posts "Worker Thread Started" as its
        // very first executable line, so the guard was disarmed milliseconds in,
        // before init had loaded a single model. It could only ever catch a
        // worker that failed to run line 1, which onerror already reports.
        //
        // That mattered most on iOS. Safari terminates a worker that exceeds the
        // tab memory ceiling WITHOUT firing onerror or any other event -- the
        // worker simply stops. Peak residency is the moment every ONNX session is
        // live, which is exactly where init posts "Preparing voice (...)" at 90%.
        // So the kill landed there, that status was the last message the UI ever
        // received, and with the startup guard already cleared and onerror never
        // firing, nothing failed the load until ENGINE_LOAD_TIMEOUT_MS -- twenty
        // minutes on mobile. Indistinguishable from a permanent hang.
        //
        // Rearming on each message instead measures what actually matters: not
        // "did the worker ever speak" but "has it gone quiet mid-init". Init
        // reports progress continuously (2/10/30/70/90 plus per-asset status), so
        // a healthy worker keeps this alive; a dead one trips it in one interval.
        // Base budget must clear every BOUNDED silent operation the worker can
        // legitimately be inside, or the watchdog kills healthy workers. The
        // longest of those is MODEL_STALL_TIMEOUT_MS (60s) on a stalled read;
        // ORT module import allows 45s. 75s clears both with margin.
        //
        // Session creation is the exception and cannot be covered by any base
        // value: ort.InferenceSession.create() is one blocking call posting
        // nothing for minutes on a phone, which is why the worker allows five
        // for it. Rather than duplicate that constant here and let the two
        // drift, the worker declares its own budget on the status that precedes
        // the blocking call and this honours it.
        const WORKER_SILENCE_TIMEOUT_MS = 75000;
        // Margin so the worker's own timeout rejects first and reports a real
        // error whenever it still can; this only fires when the worker is gone
        // and no rejection is possible.
        const WORKER_PHASE_GRACE_MS = 30000;
        let workerSilenceBudgetMs = WORKER_SILENCE_TIMEOUT_MS;
        let startupTimerId = null;
        const failWorkerStartup = (message) => {
          if (workerObj.ready || resolved) return;
          workerFailed++;
          console.error(`${engineLabel} Worker ${i}: ${message}`);
          if (window.Diagnostics) {
            window.Diagnostics.log('ERROR', message, {
              worker: i,
              workerScript,
              lastStatus: workerObj._lastStatus || null,
              lastProgress: workerObj._lastProgress ?? null,
            });
          }
          worker.terminate();
          done(false);
          if ((workersReady + workerFailed) === nWorkers) {
            _setNeuralState(workersReady > 0 ? 'ready' : 'failed');
            if (_engineReadyResolve) { _engineReadyResolve(); _engineReadyResolve = null; }
          }
        };
        const clearStartupWatchdog = () => {
          if (startupTimerId !== null) {
            clearTimeout(startupTimerId);
            startupTimerId = null;
          }
        };
        const armStartupWatchdog = () => {
          clearStartupWatchdog();
          if (workerObj.ready || resolved) return;
          const budget = workerSilenceBudgetMs;
          startupTimerId = setTimeout(() => {
            const stalledAt = workerObj._lastStatus
              ? ` (last status: ${workerObj._lastStatus})`
              : '';
            failWorkerStartup(
              `${engineLabel} worker went silent for ${Math.round(budget / 1000)}s during startup${stalledAt}`
              + ' — treating it as terminated (on iOS this is normally the tab memory ceiling).',
            );
          }, budget);
        };
        armStartupWatchdog();

        worker.onmessage = (e) => {
          const data = e.data;
          // Only a terminal outcome disarms the watchdog; everything else is
          // proof of life and pushes the deadline out.
          if (data?.type === 'init_done' || data?.type === 'ready' || data?.type === 'loaded'
              || data?.type === 'bundle_loaded' || data?.type === 'init_error' || data?.type === 'error') {
            clearStartupWatchdog();
          } else {
            // A declared blocking phase buys its own budget for the NEXT silent
            // stretch only; anything else returns to the base budget, so a long
            // session creation cannot leave the watchdog permanently relaxed.
            const declared = Number(data?.budgetMs);
            workerSilenceBudgetMs = (data?.phase === 'blocking' && Number.isFinite(declared) && declared > 0)
              ? declared + WORKER_PHASE_GRACE_MS
              : WORKER_SILENCE_TIMEOUT_MS;
            armStartupWatchdog();
          }
          if (typeof data?.status === 'string') workerObj._lastStatus = data.status;
          if (data?.info?.progress !== undefined) workerObj._lastProgress = data.info.progress;

          if (data.type === 'progress' && i === 0) {
            const info = data.info;
            if (info?.status === 'progress' || data.progress !== undefined) {
              let pct = info?.progress !== undefined ? info.progress : (data.progress !== undefined ? data.progress : 0);
              if (!pct && info?.total) pct = (info.loaded / info.total) * 100;
              const loadedBytes = Number(info?.loadedBytes || info?.loaded || 0);
              const totalBytes = Number(info?.totalBytes || info?.total || 0);
              window._pocketLoadTelemetry = {
                progress: pct,
                lastProgressAt: Date.now(),
                loadedBytes,
                totalBytes,
                asset: info?.asset || null,
              };
              const byteText = loadedBytes && totalBytes
                ? ` (${(loadedBytes / 1048576).toFixed(1)} / ${(totalBytes / 1048576).toFixed(1)} MiB)`
                : '';
              _setStatus(`Downloading model weights... ${Math.round(pct)}%${byteText}`);
              _setProgressFill(pct);
            } else if (info?.status === 'ready' || info?.status === 'done' || data.status === 'ready') {
              _setStatus('Model loaded!');
              _setProgressFill(100);
            }
          } else if (data.type === 'status' && i === 0 && data.state === 'loading') {
            window._pocketLoadTelemetry.lastProgressAt = Date.now();
            _setStatus(data.status || `Preparing ${engineLabel}...`);
          } else if (data.type === 'diagnostic') {
            // INFO-level worker telemetry (per-paragraph pipeline stats) floods
            // the console on long cache jobs and adds nothing the diagnostics
            // buffer below doesn't already capture. Surface only WARN/ERROR to
            // the raw console; keep every level in Diagnostics for observability.
            if (data.level === 'WARN' || data.level === 'ERROR') {
              console.log(`[${engineLabel} Worker ${i} ${data.level}]`, data.message);
            }
            if (window.Diagnostics) window.Diagnostics.log(data.level, data.message);
            if (data.level === 'WARN' && i === 0) _setStatus('Hardware issue detected,auto-falling back...');
          // 'backend_status' was the reply to probe_backend/profile_backend,
          // neither of which anything ever posted; both were removed in the
          // 2026-09-04 audit, and no worker sends this any more.
          } else if (data.type === 'backend_selected') {
            const telemetry = data.telemetry || {};
            Object.assign(_pocketBackendRuntime, telemetry, {
              selectedBackend: telemetry.selectedBackend || _pocketBackendRuntime.selectedBackend,
              precision: telemetry.precision || _pocketBackendRuntime.precision,
              modelRevision: telemetry.modelRevision || _pocketBackendRuntime.modelRevision,
              threadCount: Number(telemetry.threads || _pocketBackendRuntime.threadCount || 1),
            });
            if (telemetry.calibrationVersion) _pocketBackendRuntime.calibration = telemetry;
            window.updatePocketBackendControl?.();
            window.refreshPerfPanel?.();
          } else if (data.type === 'calibration_progress') {
            _setStatus(data.text || `Optimizing narration: ${data.backend || data.stage || ''} ${data.run || ''}/${data.total || ''}`.trim());
            window.dispatchEvent(new CustomEvent('pocket-backend-progress', { detail: data }));
          } else if (data.type === 'calibration_result') {
            const result = data.result || {};
            _pocketCalibration = result;
            _pocketBackendRuntime.calibration = result;
            _pocketBackendRuntime.selectedBackend = result.selectedBackend || 'wasm';
            _pocketBackendRuntime.precision = _pocketBackendRuntime.selectedBackend === 'webgpu' ? 'fp16' : 'int8';
            _pocketBackendRuntime.modelRevision = _pocketBackendRuntime.selectedBackend === 'webgpu' ? POCKET_WEBGPU_MODEL_REVISION : POCKET_WASM_MODEL_REVISION;
            _pocketBackendRuntime.gpuResidentStateBytes = _pocketBackendRuntime.selectedBackend === 'webgpu' ? POCKET_GPU_RESIDENT_STATE_BYTES : 0;
            _pocketBackendRuntime.rejectionReason = result.rejectionReason || '';
            _pocketBackendRuntime.graphCapture = _pocketBackendRuntime.selectedBackend === 'webgpu' && result.graphCapture === true;
            _pocketBackendRuntime.mimiProvider = _pocketBackendRuntime.selectedBackend === 'webgpu'
              ? (result.mimiProvider || 'wasm-threaded')
              : 'wasm-threaded';
            _pocketBackendRuntime.gpuSyncGroupBlocks = _pocketBackendRuntime.selectedBackend === 'webgpu'
              ? Number(result.gpuSyncGroupBlocks || 4)
              : 1;
            // How far the GPU vocoder's own output sits from the WASM one on
            // this machine, and how reproducible that machine is run to run.
            // Recorded because it cannot be measured anywhere else: a GPU that
            // decodes badly is not reproducible off the device it happens on,
            // and every other quality number here is blind to it.
            _pocketBackendRuntime.mimiFidelitySnrDb = Number.isFinite(result.mimiFidelitySnrDb)
              ? result.mimiFidelitySnrDb : null;
            _pocketBackendRuntime.mimiFidelityControlDb = Number.isFinite(result.mimiFidelityControlDb)
              ? result.mimiFidelityControlDb : null;
            writePocketCalibration(localStorage, _pocketBackendContext, result);
            window.updatePocketBackendControl?.();
            window.refreshPerfPanel?.();
          } else if (data.type === 'gpu_lost' || data.type === 'backend_fallback') {
            const sustainedOnly = data.sustained === true;
            _pocketGpuFailureCount = Math.max(_pocketGpuFailureCount + 1, Number(data.failures || 0));
            Object.assign(_pocketBackendRuntime, {
              selectedBackend: 'wasm', precision: 'int8', modelRevision: POCKET_WASM_MODEL_REVISION,
              gpuResidentStateBytes: 0, rejectionReason: data.reason || 'WebGPU failed; switched to WASM.',
              graphCapture: false, mimiProvider: 'wasm-threaded', gpuSyncGroupBlocks: 1,
              demotedFromWebGpu: true,
            });
            const demoteReason = data.reason || 'WebGPU failed; switched to WASM.';
            // Persist demotion for a genuine hard failure (init, OOM, gpu_lost,
            // invalid audio) so the next cold start does not re-download the FP16
            // bundle and re-fail the same way. A sustained/parity miss is only
            // evidence WebGPU lost to WASM on THIS run's paragraphs (thermal
            // state, a background tab, one unusually long paragraph) — not proof
            // the backend is broken on this device — so keep it session-local and
            // let the next session try WebGPU fresh instead of banning it forever.
            if (!sustainedOnly) {
              writeWebGpuDemotion(localStorage, _pocketBackendContext || {
                browserMajor: browserMajorVersion(),
                isolated: window.crossOriginIsolated === true,
                platform: detectMobilePlatform(navigator.userAgent || ''),
                userAgent: navigator.userAgent || '',
              }, demoteReason);
            }
            if (_pocketCalibration) {
              _pocketCalibration = {
                ..._pocketCalibration,
                selectedBackend: 'wasm',
                optimistic: false,
                demotedFromWebGpu: true,
                rejectionReason: demoteReason,
                graphCapture: false,
                mimiProvider: 'wasm-threaded',
                gpuSyncGroupBlocks: 1,
              };
              _pocketBackendRuntime.calibration = _pocketCalibration;
              if (!sustainedOnly) writePocketCalibration(localStorage, _pocketBackendContext, _pocketCalibration);
            }
            // Clear measured calibration payloads after repeated hard failures, but
            // keep the sticky demotion flag so optimistic WebGPU does not return.
            if (!sustainedOnly && _pocketGpuFailureCount >= 3) {
              clearPocketCalibrations(localStorage);
              _pocketCalibration = {
                calibrationVersion: POCKET_CALIBRATION_VERSION,
                selectedBackend: 'wasm',
                demotedFromWebGpu: true,
                rejectionReason: demoteReason,
                threadCount: _pocketBackendRuntime.threadCount || 1,
              };
              writePocketCalibration(localStorage, _pocketBackendContext, _pocketCalibration);
            }
            window.Diagnostics?.log('WARN', 'Pocket WebGPU fell back to WASM', { reason: data.reason, failures: _pocketGpuFailureCount, sustained: sustainedOnly });
            _setStatus(sustainedOnly
              ? 'WebGPU fell behind WASM; continuing with threaded WASM...'
              : 'Switching to threaded WASM...');
          } else if (data.type === 'wasm_rtf_sample') {
            const measured = Number(data.realTimeFactor);
            if (Number.isFinite(measured) && measured > 0 && Number(data.audioDurationSec || 0) >= 2) {
              _pocketBackendRuntime.wasmReferenceRtf = measured;
              if (_pocketCalibration) {
                _pocketCalibration = { ..._pocketCalibration, measuredWasmRtf: measured };
                _pocketBackendRuntime.calibration = _pocketCalibration;
                writePocketCalibration(localStorage, _pocketBackendContext, _pocketCalibration);
              }
              window.Diagnostics?.log('INFO', 'Measured WASM RTF for parity demotion', { measuredWasmRtf: measured });
            }
          } else if (data.type === 'generation_progress') {
            window._pocketGenerationProgress = {
              frames: Number(data.frames) || 0,
              elapsedMs: Number(data.elapsedMs) || 0,
              backend: data.backend || 'wasm',
              at: Date.now(),
            };
          } else if (data.type === 'audio_segment') {
            ttsQueue[data.id]?.onSegment?.(data);
          } else if (data.type === 'voice_evicted') {
            const evicted = String(data.voiceName || '');
            _encodedPocketVoices.delete(evicted);
            // Drop any request that had been resolved onto this asset, so the
            // next lookup reloads instead of returning an id the worker just
            // dropped from its voice table.
            for (const [requested, resolved] of _pocketVoiceFallbacks) {
              if (resolved === evicted) {
                _pocketVoiceFallbacks.delete(requested);
                _encodedPocketVoices.delete(requested);
              }
            }
          } else if (data.type === 'init_done' || data.type === 'ready' || data.type === 'loaded' || data.type === 'bundle_loaded') {
            // What ORT was ACTUALLY configured with beats what the plan asked
            // for. Both StyleTTS2 workers report their real numThreads here and
            // nothing read it; Pocket sends no telemetry on init_done at all, so
            // this is a no-op for it. Same merge shape as 'backend_selected'.
            if (data.telemetry && typeof data.telemetry === 'object') {
              const telemetry = data.telemetry;
              Object.assign(_pocketBackendRuntime, telemetry, {
                selectedBackend: telemetry.selectedBackend || _pocketBackendRuntime.selectedBackend,
                precision: telemetry.precision || _pocketBackendRuntime.precision,
                modelRevision: telemetry.modelRevision || _pocketBackendRuntime.modelRevision,
                threadCount: Number(telemetry.threads || _pocketBackendRuntime.threadCount || 1),
              });
              window.updatePocketBackendControl?.();
              window.refreshPerfPanel?.();
            }
            if (!workerObj.ready) {
              workerObj.ready = true;
              workersReady++;
              done(true);
              if ((workersReady + workerFailed) === nWorkers) {
                if (workersReady > 0) {
                  _setNeuralState('ready');
                  if (_engineReadyResolve) {
                    _engineReadyResolve();
                    _engineReadyResolve = null;
                  }
                  _setStatus('Neural engine ready - synthesizing audio...');
                  ui.companion('virtue_holding_bubble_happy_no_paws');
                  ui.say(`${engineLabel} loaded! Ready for high-quality narration.`, 4000);
                } else {
                  _setNeuralState('failed');
                  if (_engineReadyResolve) {
                    _engineReadyResolve();
                    _engineReadyResolve = null;
                  }
                }
              }
            }
          } else if (data.type === 'init_error' || data.type === 'error') {
            if (!workerObj.ready && !resolved) {
              workerFailed++;
              console.error(`${engineLabel} Worker ${i} init failed:`, data.error);
              done(false);
              if ((workersReady + workerFailed) === nWorkers) {
                if (workersReady > 0) {
                  _setNeuralState('ready');
                  if (_engineReadyResolve) {
                    _engineReadyResolve();
                    _engineReadyResolve = null;
                  }
                  _setStatus('Neural engine ready - synthesizing audio...');
                  ui.companion('virtue_holding_bubble_happy_no_paws');
                  ui.say(`${engineLabel} loaded! Ready for high-quality narration.`, 4000);
                } else {
                  _setNeuralState('failed');
                  if (_engineReadyResolve) {
                    _engineReadyResolve();
                    _engineReadyResolve = null;
                  }
                }
              }
            }
          } else if (data.type === 'generation_started') {
            // The worker has STARTED this job, as opposed to queued it.
            ttsQueue[data.id]?.onStarted?.();
          } else if (data.type === 'generate_done' || data.type === 'complete') {
            // activeTasks is released in _runPocketWorkerGeneration's finally,
            // which covers this path AND the timeout path. Decrementing here too
            // released one dispatch twice, so with a two-worker cache pool a
            // still-busy worker reported activeTasks 0 and _selectReadyPocketWorker
            // stacked the next paragraph onto it while the other worker idled.
            if (ttsQueue[data.id]) {
              ttsQueue[data.id].resolve(data);
              delete ttsQueue[data.id];
            }
          } else if (data.type === 'generate_error') {
            if (ttsQueue[data.id]) {
              ttsQueue[data.id].reject(new Error(data.error));
              delete ttsQueue[data.id];
            }
          }
        };

        worker.onerror = (err) => {
          clearStartupWatchdog();
          const errMsg = err?.message || (err?.filename ? `${err.filename}:${err.lineno}:${err.colno}` : (typeof err === 'string' ? err : 'Worker initialization error'));
          if (!workerObj.ready && !resolved) {
            workerFailed++;
            console.error(`${engineLabel} Worker ${i} crashed (onerror):`, errMsg, err);
            if (window.Diagnostics) window.Diagnostics.log('ERROR', `Worker ${i} crashed`, { message: errMsg, filename: err?.filename, lineno: err?.lineno, colno: err?.colno });
            done(false);
            if ((workersReady + workerFailed) === nWorkers) {
              if (workersReady > 0) {
                _setNeuralState('ready');
                _setStatus('Neural engine ready - synthesizing audio...');
              } else {
                _setNeuralState('failed');
              }
              if (_engineReadyResolve) { _engineReadyResolve(); _engineReadyResolve = null; }
            }
          } else if (workerObj.ready) {
            // Post-ready crash: onerror here used to be a no-op, stranding the
            // in-flight generation on the 600s timeout. Recover instead.
            _recoverFromPocketWorkerCrash(workerObj, err?.message || 'worker crashed');
          }
        };

        worker.postMessage({
          type: 'init',
          // The engine actually being started. Neither worker reads this today,
          // but a message that names the wrong engine is a trap for the next
          // thing that does -- and this whole file's history is that trap.
          voiceEngine: engine,
          // ...and the voices that engine owns, from the single catalog rather
          // than a copy inside the worker. A StyleTTS2 worker builds a URL
          // straight from the id it is given, so one belonging to another
          // engine becomes a 404 per paragraph rather than an error anybody can
          // read. Empty for Pocket, which validates its own packs.
          voiceIds: (typeof voicesForEngine === 'function' ? voicesForEngine(engine) : []).map((v) => v.id),
          backendPreference: backendPlan.preference,
          selectedBackend: backendPlan.selectedBackend,
          wasmThreadCount: backendPlan.threadCount,
          wasmReferenceRtf: _pocketBackendRuntime.wasmReferenceRtf,
          graphCapture: _pocketBackendRuntime.graphCapture,
          mimiProvider: _pocketBackendRuntime.mimiProvider,
          gpuSyncGroupBlocks: _pocketBackendRuntime.gpuSyncGroupBlocks,
          constrainedMemoryMode: window.isPocketDeviceMemorySafeMode?.() !== false,
          // Every supported phone has the memory for the full-quality models;
          // this is false only when loading them has already lost the page here.
          fullQuality: _pocketFullQuality(),
          // Resolved here because WorkerNavigator has no maxTouchPoints, so the
          // worker cannot distinguish an iPad from a Mac on its own.
          clientPlatform: detectMobilePlatform(navigator.userAgent || ''),
        });
      });
    };

    // Fix Memory/Cache Stampede: Wait for all workers to download/init sequentially
    // Concurrent initialization of 8 workers causes massive memory spikes (OOM) and crashes the Web Worker
    // ── Hard timeout on engine load ──────────────────────────────────────
    // Allow slow first-time mobile downloads while still bounding a silent
    // network or worker failure. The timer now covers worker creation too.
    const isMobileDevice = isMobileLikePlatform(navigator.userAgent || '');
    const ENGINE_LOAD_TIMEOUT_MS = (isMobileDevice ? 20 : 12) * 60 * 1000;
    const engineLoadTimeout = new Promise((_, reject) => {
      engineLoadTimerId = setTimeout(
        () => reject(new Error(`Engine load timed out after ${Math.round(ENGINE_LOAD_TIMEOUT_MS / 60000)} minutes`)),
        ENGINE_LOAD_TIMEOUT_MS,
      );
    });
    const initializeWorkers = async () => {
      for (let i = 0; i < nWorkers; i++) {
        await spawnWorker(i);
      }
      await _engineReadyPromise;
    };
    await Promise.race([initializeWorkers(), engineLoadTimeout]);
    clearTimeout(engineLoadTimerId);
    if (neuralState === 'failed') throw new Error('Worker init failed');
  } catch (e) {
    _setNeuralState('failed');
    console.error(`Failed to load ${engineLabel} Web Workers:`, e);
    ttsWorkers.forEach(w => {
      if (w && w.worker) w.worker.terminate();
    });
    ttsWorkers = [];
    if (_engineReadyResolve) {
      _engineReadyResolve();
      _engineReadyResolve = null;
    }
    if (!options.suppressDegrade) _degradeNarrationEngine(engineLabel, e);
  } finally {
    clearTimeout(engineLoadTimerId);
    _setPlayBtnLoading(false);
    try { localStorage.removeItem(POCKET_TTS_INIT_PENDING_KEY); } catch (_) {}
    _endPocketLoad(neuralState === 'ready');
  }

  _pocketInitializationMs = Math.round(performance.now() - initializationStartedAt);
  return neuralState === 'ready';
}

// A failed engine steps DOWN the ladder before it gives up on neural narration
// altogether.
//
// This used to go straight from any neural engine to the device voice. The
// three tiers exist precisely because devices differ in what they can hold, so
// jumping the whole ladder threw away the two answers most likely to work: a
// phone that cannot sustain Pocket over a long session -- thermally, or once
// other tabs have taken the memory -- can almost always still run Kokoro, and
// failing that, the device voice still speaks. Trading a neural voice for a robotic one on
// the first worker death is the single biggest quality cliff in the app, and it
// is at its most likely hours into a session, which is exactly when a reader is
// least willing to lose the narrator.
//
// In memory only, like _fallbackToWebSpeech: the reader's saved preference is
// never rewritten, and a reload retries their real choice from the top.
const _failedNarrationEngines = new Set();
window._failedNarrationEngines = _failedNarrationEngines;

function _nextNarrationTierDown(engine) {
  const index = NARRATION_ENGINE_TIERS.indexOf(engine);
  if (index <= 0) return null;   // unknown, or already the lightest tier
  for (let next = index - 1; next >= 0; next -= 1) {
    const candidate = NARRATION_ENGINE_TIERS[next];
    if (!_failedNarrationEngines.has(candidate)) return candidate;
  }
  return null;
}

function _degradeNarrationEngine(engineLabel, error) {
  const failed = _resolveActiveEngine();
  _failedNarrationEngines.add(failed);
  const nextEngine = _nextNarrationTierDown(failed);
  if (!nextEngine || nextEngine === DEVICE_VOICE_ENGINE) {
    // Nothing lighter left to try. The device voice is the honest answer now,
    // and it has its own path: it is not a worker, so it must not be recorded
    // as a runtime engine override.
    _fallbackToWebSpeech();
    return false;
  }
  window.Diagnostics?.log?.('WARN', 'Narration engine failed; stepping down a tier', {
    failed,
    nextEngine,
    reason: error?.message || String(error || ''),
    alreadyFailed: [..._failedNarrationEngines],
  });
  // Reflect it in the controls WITHOUT persisting, so the reader can see which
  // engine is actually speaking and still finds their own choice next launch.
  for (const id of ['voice-engine-select', 'reader-engine-select']) {
    const select = document.getElementById(id);
    if (select && [...select.options].some((option) => option.value === nextEngine)) {
      select.value = nextEngine;
    }
  }
  window._pocketRuntimeEngineOverride = nextEngine;
  ui.notify(
    `${engineLabel} could not start on this device. Switching to ${nextEngine} narration.`,
  );
  // The voice must move with the engine. A voice id from the failed engine
  // handed to the next one is an unknown id at the worker, which stalls for 60 s
  // rather than failing -- the same contract the retired-voice aliases protect.
  try {
    const current = _savedVoiceForEngine(failed);
    const coerced = coerceVoiceForEngine(nextEngine, current);
    if (coerced && coerced !== current) ui.voiceListChanged(nextEngine);
  } catch (_) { /* the selector is cosmetic here; the engine switch is what matters */ }
  return true;
}
window._degradeNarrationEngine = _degradeNarrationEngine;

// A neural engine that fails to load must not rewrite the reader's saved
// preference, and it must not silence the fallback it just promised.
//
// This called switchReaderVoiceEngine('webspeech'), which did two things it had
// no business doing. It PERSISTED voiceEngine: 'webspeech', so a single
// transient failure demoted the profile for good -- and since only a neural
// engine starts a cache job, every later story open then skipped the
// "Preparing Narration" modal with nothing on screen to explain why. And it
// called pausePlayback(), which cleared window.isPlaying, so the caller took
// its "User paused during generation" exit and the device voice this function
// announces never spoke a word. The reader got silence AND a downgraded
// account, from one failed worker.
//
// Now the failure is recorded in memory for this page only. Playback keeps
// running so _playGeneratedAudio can finish the paragraph on the device voice,
// a reload retries the neural engine, and picking one in Settings clears it.
function _fallbackToWebSpeech() {
  const _setStatus = (msg) => ui.status(msg);

  _setStatus('Engine failed to load. Check diagnostics for details.');
  window._pocketNeuralEngineUnavailable = true;

  // Reflect the temporary state in the controls WITHOUT writing it to the
  // profile, so the reader can see which voice is speaking and still finds
  // their own choice intact next launch.
  const controlValue = 'webspeech';
  const globalSel = document.getElementById('voice-engine-select');
  if (globalSel) globalSel.value = controlValue;
  const playbarSel = document.getElementById('reader-engine-select');
  if (playbarSel) playbarSel.value = controlValue;
  const voiceSelector = document.getElementById('voice-selector');
  if (voiceSelector && 'speechSynthesis' in window) {
    const voices = window.speechSynthesis.getVoices();
    if (voices.length === 0) {
      window.speechSynthesis.onvoiceschanged = () => {
        _populateWebSpeechVoices(voiceSelector, window.speechSynthesis.getVoices());
      };
    } else {
      _populateWebSpeechVoices(voiceSelector, voices);
    }
  }

  window.Diagnostics?.log('WARN', 'Neural engine unavailable for this session; using the device voice', {
    engine: loadedVoiceEngine || 'unknown',
    persisted: false,
  });
  ui.companion('virtue_annoyed_bubble');
  ui.say(
    "Couldn't load the neural engine, so I'll read with the device voice for now. Your saved choice is untouched — reload to try again.",
    7000,
  );
}

// ── Play button + Media Session ───────────────────────────────────────────
// Single place to set the play button state AND update the OS lock-screen card.
function _updatePlayButton(playing) {
  const btn = document.getElementById('play-btn-main');
  if (btn && !btn.dataset.prevHtml) {
    btn.innerHTML = playing ? 'Pause' : 'Play';
  }
  ui.playstate(playing);
  _updateMediaSession(playing);
}

let _mediaSessionActionsBound = false;
// Set by a Play that came from outside the page (lock screen, headset).
let _autoStartWhenReady = false;

function _setMediaPositionState() {
  if (!('mediaSession' in navigator) || !(window.currentAudio instanceof HTMLAudioElement)) return;
  const audio = window.currentAudio;
  const duration = Number(audio.duration);
  const position = Number(audio.currentTime);
  const playbackRate = Number(audio.playbackRate) || 1;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return;
  try {
    navigator.mediaSession.setPositionState({
      duration,
      position: Math.min(Math.max(0, position), duration),
      playbackRate,
    });
  } catch (_) {
    // Some mobile implementations expose MediaSession without position state.
  }
}

function _bindMediaElementSession(audio) {
  if (!audio || audio.dataset.prMediaSessionBound === '1') return;
  audio.dataset.prMediaSessionBound = '1';
  ['loadedmetadata', 'durationchange', 'timeupdate', 'ratechange', 'seeked'].forEach((eventName) => {
    audio.addEventListener(eventName, _setMediaPositionState);
  });
  audio.addEventListener('timeupdate', () => {
    if (typeof _onAudioClockPump === 'function') _onAudioClockPump();
  });
}

function _bindMediaSessionActions() {
  if (_mediaSessionActionsBound || !('mediaSession' in navigator)) return;
  _mediaSessionActionsBound = true;
  const bind = (action, handler) => {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch (_) {}
  };
  // Play from the lock screen, Control Centre or a headset. There is no screen
  // to show a "preparing" state on and nobody to tap a second time, so a start
  // the runway gate holds back must begin on its own once the paragraphs are
  // ready (_autoStartWhenReady). And if the app already believes it is playing
  // but no audio is running, this press is the listener asking why: recover.
  bind('play', () => {
    if (!window.currentStory) return;
    if (window.isPlaying) { _recoverStalledPlayback('media-session'); return; }
    _autoStartWhenReady = true;
    window.togglePlayState?.();
  });
  bind('pause', () => { if (window.isPlaying) window.pausePlayback?.(); });
  // Stop is not Pause. This was bound to pausePlayback, which leaves the
  // metadata in place -- so the lock-screen / Control Centre entry stayed on
  // screen after Stop was pressed, and pressing that entry focuses whichever
  // app OWNS the audio session. Inside another app's in-app browser (Discord,
  // for instance) the owner is that app, so Stop appeared to launch Discord.
  bind('stop', () => releaseAudioSession());
  bind('previoustrack', () => window.skipChapter?.(-1));
  bind('nexttrack', () => window.skipChapter?.(1));
  bind('seekbackward', () => window.skipParagraph?.(-1));
  bind('seekforward', () => window.skipParagraph?.(1));
  bind('seekto', (details) => {
    const audio = window.currentAudio;
    if (audio instanceof HTMLAudioElement && Number.isFinite(details?.seekTime)) {
      audio.currentTime = Math.max(0, Math.min(Number(details.seekTime), Number(audio.duration) || 0));
    }
  });
}

function _updateMediaSession(playing) {
  if (!('mediaSession' in navigator) || !window.currentStory) return;
  // Once the session has been released, only an actual play may revive it.
  // Both stopBgKeepAlive and the visibilitychange handler call through here
  // with playing=false as a matter of course, and republishing metadata there
  // would put the Now Playing entry straight back on the lock screen moments
  // after Stop removed it. playbackState is the released marker -- nothing else
  // sets it to 'none'.
  if (!playing) {
    try {
      if (navigator.mediaSession.playbackState === 'none') return;
    } catch (_) { /* older engines: fall through and update as before */ }
  }
  const story   = window.currentStory;
  const chapIdx = window.currentChapterIndex || 0;
  const chTitle = story.chapters?.[chapIdx]?.title || `Chapter ${chapIdx + 1}`;
  const bufText = lastStatus();
  const cacheHint = (bufText && bufText !== 'Buffer idle.') ? ` · ${bufText}` : '';
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title:   chTitle,
      artist:  story.author || 'Unknown author',
      album:   story.title  || 'Pocket Reader',
      artwork: [
        { src: new URL('assets/img/reader%20512.png', document.baseURI).href, sizes: '512x512', type: 'image/png' },
        { src: new URL('assets/img/reader%20192.png', document.baseURI).href, sizes: '192x192', type: 'image/png' },
      ]
    });
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    _bindMediaSessionActions();
    _setMediaPositionState();
  } catch(e) { /* MediaSession not supported */ }
}
window._updateMediaSession = _updateMediaSession;

// ── iOS / Android / Desktop background audio keep-alive ─────────────────────
// Plays a silent looping audio stream during active narration or background caching
// so OS power managers treat the tab process as an active media player, avoiding
// Web Worker suspension and timer clamping when screen is off or locked.
let _bgKeepAlive = null;
function _ensureBgKeepAlive() {
  if (_bgKeepAlive) return _bgKeepAlive;
  // Shortest possible valid WAV (1 sample, silence)
  const silWav = 'data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';
  _bgKeepAlive = new Audio(silWav);
  _bgKeepAlive.loop   = true;
  _bgKeepAlive.volume = 0.001; // near-inaudible but keeps session alive
  _bgKeepAlive.playsInline = true;
  _bgKeepAlive.setAttribute?.('playsinline', '');
  // The narration element's clock stops between clips, which is exactly when a
  // stalled hand-over needs noticing. This loop plays throughout, so it drives
  // the same pump (lookahead, staging, and the stall watchdog).
  _bgKeepAlive.addEventListener('timeupdate', () => {
    if (typeof _onAudioClockPump === 'function') _onAudioClockPump();
  });
  if (typeof document !== 'undefined' && document.body) {
    document.body.appendChild(_bgKeepAlive);
  }
  return _bgKeepAlive;
}

export function preparePocketMobileMediaSession() {
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
    || (navigator.maxTouchPoints || 0) > 0;
  if (!mobile) return false;

  // Use the same media element that later receives narrated blobs. Calling
  // play() here, directly in the user's tap, grants iOS playback permission to
  // that element before model loading and synthesis cross async boundaries.
  if (!_premiumAudio) {
    _premiumAudio = new Audio();
  }
  // Declare the page a playback app where the browser lets it (Safari 16.4+).
  // Left on "auto", iOS decides per element, and an element that is briefly
  // between clips can be treated as ambient sound: silenced by the ring switch
  // and first in line to be stopped when the screen locks.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
  _premiumAudio.preload = 'auto';
  _premiumAudio.playsInline = true;
  _premiumAudio.setAttribute?.('playsinline', '');
  _premiumAudio.setAttribute?.('webkit-playsinline', '');
  _bindMediaElementSession(_premiumAudio);
  window.currentAudio = _premiumAudio;
  const keepAlive = _ensureBgKeepAlive();
  const hasPausedNarration = _premiumAudio.dataset?.pocketNarration === '1'
    && Boolean(_premiumAudio.src);
  if (!hasPausedNarration && (!_premiumAudio.src || _premiumAudio.dataset?.pocketUnlock !== '1')) {
    _premiumAudio.src = keepAlive.src;
    _premiumAudio.loop = true;
    _premiumAudio.volume = 0.001;
    if (_premiumAudio.dataset) _premiumAudio.dataset.pocketUnlock = '1';
    _premiumAudio.play().catch(() => {});
  }

  // No AudioContext is created here. Mobile narration plays through the media
  // element above and never routes through a graph, so the context this used to
  // build was resumed on every paragraph and then never connected to anything --
  // dead weight on the platform most sensitive to audio-session churn.
  return true;
}
window.preparePocketMobileMediaSession = preparePocketMobileMediaSession;

export function startBgKeepAlive() {
  const audio = _ensureBgKeepAlive();
  if (audio && audio.paused) {
    audio.play().catch(() => {});
  }
  if (_premiumAudio?.dataset?.pocketUnlock === '1' && _premiumAudio.paused) {
    _premiumAudio.play().catch(() => {});
  }
  if (window.isPlaying) _updateMediaSession(true);
}
export function stopBgKeepAlive() {
  const isCachingActive = Boolean(window.BufferManager?.isActive && !window.BufferManager?.paused);
  if (_bgKeepAlive && !_bgKeepAlive.paused && !window.isPlaying && !isCachingActive) {
    try { _bgKeepAlive.pause(); } catch (_) {}
  }
  if (_premiumAudio?.dataset?.pocketUnlock === '1'
      && !_premiumAudio.paused && !window.isPlaying && !isCachingActive) {
    try { _premiumAudio.pause(); } catch (_) {}
  }
  if (!window.isPlaying) _updateMediaSession(false);
}
window.startBgKeepAlive = startBgKeepAlive;
window.stopBgKeepAlive  = stopBgKeepAlive;

// Hand the audio session back to the OS completely: stop narration, stop BOTH
// silent keep-alive loops, and remove the Now Playing entry.
//
// stopBgKeepAlive deliberately will not touch the loops while window.isPlaying
// is true, which is correct for an ordinary pause and wrong for every way a
// session can END. Nothing released them on teardown, and they are what makes
// iOS treat the page as an active media player: narration could carry on -- and
// keep other players ducked -- after the browser had been dismissed, with the
// only visible control being one that focuses the owning app.
//
// Used for Stop, for the end of a story, and for a page that is actually going
// away. NOT for pause: a paused session keeps its metadata so the listener can
// resume from the lock screen.
export function releaseAudioSession() {
  window.isPlaying = false;
  try { _activePocketStream?.stop?.(); } catch (_) {}
  _activePocketStream = null;
  const narration = window.currentAudio;
  if (narration instanceof HTMLAudioElement && !narration.paused) {
    try { narration.pause(); } catch (_) {}
  }
  for (const element of [_bgKeepAlive, _premiumAudio]) {
    if (element && !element.paused) {
      try { element.pause(); } catch (_) {}
    }
  }
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = null;
    } catch (_) {}
  }
  try { _updatePlayButton(false); } catch (_) {}
  try { _setControlsLockedSafe(false); } catch (_) {}
}
window.releaseAudioSession = releaseAudioSession;

function _setControlsLockedSafe(locked) {
  if (typeof window._setControlsLocked === 'function') window._setControlsLocked(locked);
}

// A page that is being destroyed must not leave audio running. persisted===true
// is the back/forward cache -- the page is frozen, not gone, and pageshow will
// bring it back, so that case is left alone.
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  releaseAudioSession();
});

// Resume after app comes back to foreground or transitions to background
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    _updateMediaSession(window.isPlaying);
    // Narration that stalled while the page was hidden starts again here.
    _recoverStalledPlayback('visible');
    _closeLockSession();
    const isCachingActive = Boolean(window.BufferManager?.isActive && !window.BufferManager?.paused);
    if (!window.isPlaying && !isCachingActive) {
      stopBgKeepAlive();
    }
  } else if (document.visibilityState === 'hidden') {
    const isCachingActive = Boolean(window.BufferManager?.isActive && !window.BufferManager?.paused);
    if (window.isPlaying || isCachingActive) {
      startBgKeepAlive();
    }
    _openLockSession();
  }
});

// ── Stall recovery ──────────────────────────────────────────────────────────
// The app can believe it is playing while nothing is: the hand-over at a
// paragraph boundary did not happen while the phone was locked (the page was
// suspended, or play() was refused). The old handler only restarted a clip that
// was paused part-way; a clip that had ENDED with no successor was left as it
// was, showing "playing" in silence until Play was toggled twice.
let _playInFlight = 0;
let _playInFlightSince = 0;
const PLAY_IN_FLIGHT_STALE_MS = 20000;

function _recoverStalledPlayback(reason) {
  if (!window.isPlaying || !window.currentStory) return false;
  if (!_isNeuralEngine(_resolveActiveEngine())) return false;
  if (window._pocketLiveSynthActive === true) return false;          // rendering this paragraph now
  if (_activePocketStream && !_activePocketStream.stopped) return false; // desktop streaming path
  const audio = window.currentAudio;
  const narrating = audio instanceof HTMLAudioElement && audio.dataset?.pocketNarration === '1';
  if (narrating && !audio.paused && !audio.ended) return false;      // healthy
  // A start that is genuinely under way is left alone, unless it has been
  // "under way" for longer than any hand-over takes.
  if (_playInFlight > 0 && Date.now() - _playInFlightSince < PLAY_IN_FLIGHT_STALE_MS) return false;
  _lockNote('recovered');
  window.Diagnostics?.log?.('WARN', 'Narration had stalled; restarting the current paragraph', {
    reason,
    clip: narrating ? (audio.ended ? 'ended' : 'paused') : 'none',
    chapIdx: window.currentChapterIndex,
    paraIdx: window.currentParagraphIndex,
  });
  if (narrating && audio.paused && !audio.ended) {
    audio.play().catch(() => { _releaseCurrentAudio(); if (window.isPlaying) playCurrentParagraph(); });
    return true;
  }
  // A clip that ended while it is still the CURRENT paragraph means the
  // `ended` handler never ran (the page was suspended across it). Playing the
  // current paragraph again would repeat what was just heard; move on instead.
  if (narrating && audio.ended
      && Number(audio.dataset.pocketChapter) === Number(window.currentChapterIndex)
      && Number(audio.dataset.pocketParagraph) === Number(window.currentParagraphIndex)) {
    _handleParagraphEnd();
    return true;
  }
  playCurrentParagraph();
  return true;
}
window._recoverStalledPlayback = _recoverStalledPlayback;
window.addEventListener('pageshow', () => { _recoverStalledPlayback('pageshow'); });

// ── Locked-screen record ────────────────────────────────────────────────────
// Background playback fails with the phone in a pocket and nobody watching a
// console. This records what happened between the page being hidden and shown
// again while narration was on: how many paragraphs played and where each came
// from, how many were rendered meanwhile, and whether narration was still
// running at the end. It is written through as it goes, so a page the system
// killed while locked still leaves its record for the next launch.
const LOCK_SESSIONS_KEY = 'pr_lock_sessions_v1';
const LOCK_SESSION_OPEN_KEY = 'pr_lock_session_open_v1';
const LOCK_SESSIONS_KEPT = 6;
let _lockSession = null;

function _readLockSessions() {
  try {
    const list = JSON.parse(localStorage.getItem(LOCK_SESSIONS_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (_) { return []; }
}

function _storeLockSession(record) {
  try {
    const list = _readLockSessions();
    list.push(record);
    localStorage.setItem(LOCK_SESSIONS_KEY, JSON.stringify(list.slice(-LOCK_SESSIONS_KEPT)));
  } catch (_) { /* storage full or blocked: the record is lost, nothing else is */ }
}

function _persistOpenLockSession() {
  if (!_lockSession) return;
  try { localStorage.setItem(LOCK_SESSION_OPEN_KEY, JSON.stringify(_lockSession)); } catch (_) {}
}

function _lockNote(field) {
  if (!_lockSession) return;
  _lockSession[field] = (_lockSession[field] || 0) + 1;
  _lockSession.lastEventAt = Date.now();
  _persistOpenLockSession();
}

function _openLockSession() {
  if (_lockSession || !window.isPlaying || !window.currentStory) return;
  const now = Date.now();
  _lockSession = {
    hiddenAt: now,
    lastEventAt: now,
    engine: _resolveActiveEngine(),
    from: { chapter: window.currentChapterIndex || 0, paragraph: window.currentParagraphIndex || 0 },
    played: 0, staged: 0, fromStorage: 0, synthesized: 0, rendered: 0,
    recovered: 0, gateHeld: 0, autoStarted: 0, playRefused: 0,
  };
  _persistOpenLockSession();
}

function _closeLockSession() {
  if (!_lockSession) return;
  const audio = window.currentAudio;
  const record = {
    ..._lockSession,
    shownAt: Date.now(),
    to: { chapter: window.currentChapterIndex || 0, paragraph: window.currentParagraphIndex || 0 },
    // Was narration actually audible when the reader came back? On a desktop a
    // paragraph that is not saved yet plays as a stream, with no media element;
    // that was recorded as "stopped" over narration that never missed a word.
    stillPlaying: Boolean(window.isPlaying && (
      (audio instanceof HTMLAudioElement && !audio.paused && !audio.ended)
      || (_activePocketStream && !_activePocketStream.stopped)
      || window._pocketLiveSynthActive === true)),
    ended: 'returned',
  };
  _lockSession = null;
  try { localStorage.removeItem(LOCK_SESSION_OPEN_KEY); } catch (_) {}
  _storeLockSession(record);
  window.Diagnostics?.log?.(record.stillPlaying ? 'INFO' : 'WARN', 'Locked-screen session', record);
}

// A record left open means the page did not survive: the system closed it
// while it was hidden. That is itself the finding.
(function _adoptOrphanedLockSession() {
  try {
    const raw = localStorage.getItem(LOCK_SESSION_OPEN_KEY);
    if (!raw) return;
    localStorage.removeItem(LOCK_SESSION_OPEN_KEY);
    const open = JSON.parse(raw);
    if (open && open.hiddenAt) _storeLockSession({ ...open, stillPlaying: false, ended: 'page-closed-while-hidden' });
  } catch (_) {}
})();

window.getLockScreenReport = () => _readLockSessions();

function _setPlayBtnLoading(loading, message = '⏳ Loading...') {
  ui.playLoading(loading, message);
  const playBtn = document.getElementById('play-btn-main');
  if (!playBtn) return;

  if (loading) {
    playBtn.disabled = true;
    playBtn.style.opacity = '0.5';
    playBtn.style.cursor = 'not-allowed';
    const old = playBtn.innerHTML;
    if (!playBtn.dataset.prevHtml) playBtn.dataset.prevHtml = old;
    playBtn.innerHTML = message;
  } else {
    playBtn.disabled = false;
    playBtn.style.opacity = '';
    playBtn.style.cursor = '';
    playBtn.innerHTML = playBtn.dataset.prevHtml || 'Play';
    delete playBtn.dataset.prevHtml;
  }
}

function _parseSafetensors(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  // Safetensors header length is an 8-byte unsigned little-endian integer
  const headerLength = Number(view.getBigUint64(0, true));

  // Extract JSON header bytes
  const jsonBytes = new Uint8Array(arrayBuffer, 8, headerLength);
  const jsonText = new TextDecoder().decode(jsonBytes);
  const header = JSON.parse(jsonText);

  const keys = Object.keys(header).filter(k => k !== '__metadata__');
  if (keys.length === 0) throw new Error("No tensors found in safetensors file");

  const result = {};
  for (const key of keys) {
    const entry = header[key];
    const [start, end] = entry.data_offsets;
    const byteOffset = 8 + headerLength + start;
    const byteLength = end - start;

    let data;
    let dtype;
    if (entry.dtype === 'F32') {
      data = new Float32Array(arrayBuffer.slice(byteOffset, byteOffset + byteLength));
      dtype = 'float32';
    } else if (entry.dtype === 'I64') {
      data = new BigInt64Array(arrayBuffer.slice(byteOffset, byteOffset + byteLength));
      dtype = 'int64';
    } else if (entry.dtype === 'BOOL') {
      data = new Uint8Array(arrayBuffer.slice(byteOffset, byteOffset + byteLength));
      dtype = 'bool';
    } else {
      // default fallback
      data = new Float32Array(arrayBuffer.slice(byteOffset, byteOffset + byteLength));
      dtype = 'float32';
    }

    result[key] = {
      data: data,
      shape: entry.shape,
      dtype: dtype
    };
  }

  return result;
}

let _encodedPocketVoices = new Set();
// requested asset id -> the asset id actually registered in the workers. Only
// differs when a voice+emotion file was missing and the loader fell back.
const _pocketVoiceFallbacks = new Map();
const _pocketVoiceLoadPromises = new Map();

// Bumped by every reset. A voice load that started before the reset must not
// write its result into the registry afterwards: the workers it registered with
// are gone, so the memo would claim a voice is loaded in a fresh worker that
// never received it, and the next generate would dispatch a voice name that
// worker does not know.
let _pocketVoiceRegistryGeneration = 0;

// Every worker teardown path invalidates the registrations, so the memo of what
// is loaded must be dropped with them or the next generate would target a voice
// the fresh worker has never been given.
function _resetPocketVoiceRegistry() {
  _pocketVoiceRegistryGeneration += 1;
  _encodedPocketVoices = new Set();
  _pocketVoiceFallbacks.clear();
  _pocketVoiceLoadPromises.clear();
}

function _sameBaseFallbackVoiceIds(targetVoice) {
  const baseVoice = _baseVoiceId(targetVoice);
  const emotions = ['neutral', 'calm', 'tired', 'happy', 'sad', 'worried'];
  const fallbacks = [];
  emotions.forEach((emotion) => {
    const asset = typeof window.resolvePocketAssetVoiceId === 'function'
      ? window.resolvePocketAssetVoiceId(baseVoice, emotion)
      : `${baseVoice}_${emotion}`;
    if (asset && asset !== targetVoice && !fallbacks.includes(asset)) fallbacks.push(asset);
  });
  const defaultAsset = typeof window.resolvePocketAssetVoiceId === 'function'
    ? window.resolvePocketAssetVoiceId(POCKET_DEFAULT_VOICE, 'neutral')
    : `${POCKET_DEFAULT_VOICE}_neutral`;
  if (defaultAsset && defaultAsset !== targetVoice && !fallbacks.includes(defaultAsset)) fallbacks.push(defaultAsset);
  if (!fallbacks.includes('alba_neutral')) fallbacks.push('alba_neutral');
  return fallbacks;
}

async function ensurePocketVoiceLoaded(voiceName) {
  const fileExt = 'safetensors';
  let targetVoice = typeof window.resolvePocketAssetVoiceId === 'function'
    ? window.resolvePocketAssetVoiceId(voiceName)
    : String(voiceName || `${POCKET_DEFAULT_VOICE}_neutral`).toLowerCase();
  // A previously-resolved request may have landed on a different asset (this
  // emotion state 404s). Return the asset actually registered in the workers,
  // otherwise generation would be dispatched with a voice name they don't know.
  if (_encodedPocketVoices.has(targetVoice)) {
    return _pocketVoiceFallbacks.get(targetVoice) || targetVoice;
  }
  if (_pocketVoiceLoadPromises.has(targetVoice)) return _pocketVoiceLoadPromises.get(targetVoice);

  // Snapshot the registry generation this load belongs to. Registration below
  // is only recorded if no teardown happened while we were awaiting.
  const registryGeneration = _pocketVoiceRegistryGeneration;

  const loadPromise = (async () => {
    let loadedVoice = targetVoice;
    const voiceLabel = typeof window.getPocketVoiceLabel === 'function'
      ? window.getPocketVoiceLabel(targetVoice)
      : targetVoice;
    console.log(`[PocketTTS] Loading custom voice: ${targetVoice}`);

    const proxyBase = window.PR_PROXY_BASE || window.POCKET_READER_CONFIG?.proxyBase || 'https://pocket-reader-proxy.alpharius67.workers.dev';
    const directB2Base = 'https://f005.backblazeb2.com/file/pocket-reader-assets';
    let url = `${proxyBase}/models/voices/${POCKET_VOICE_PACK_PATH}${targetVoice}.${fileExt}?rev=${POCKET_VOICE_PACK_REV}`;
    // The key this request started at. `url` is reassigned when a fallback
    // candidate wins, so keep the original for the Cache Storage write below.
    const requestedUrl = url;
    const directPrimaryUrl = `${directB2Base}/voices/${POCKET_VOICE_PACK_PATH}${targetVoice}.${fileExt}?rev=${POCKET_VOICE_PACK_REV}`;

    let cache = null;
    let buffer = null;
    try {
      cache = await caches.open("pocket-voices");
      const cachedResponse = await cache.match(url) || await cache.match(directPrimaryUrl);
      if (cachedResponse) {
        buffer = await cachedResponse.arrayBuffer();
        console.log(`[PocketTTS] Loaded voice ${targetVoice} from Cache Storage.`);
      }
    } catch (e) {
      // Some browsers/private-mode/quota states throw "Unexpected internal
      // error" from CacheStorage.open. It is non-fatal — the voice fetch below
      // still hits the browser HTTP cache — so warn only ONCE per session
      // instead of on every voice load and every worker recycle (which was the
      // repeated console warning). The persistent-cache layer is simply skipped.
      if (!window._pocketVoiceCacheWarned) {
        window._pocketVoiceCacheWarned = true;
        console.warn("Pocket TTS voice CacheStorage unavailable; using HTTP cache instead.", e?.name || e);
      }
    }

    if (!buffer) {
      ui.companion('virtue_thinking');
      ui.say(`Preparing neural voice (${voiceLabel})...`, 4000);

      try {
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        buffer = await response.arrayBuffer();
      } catch (fetchErr) {
        console.warn(`[PocketTTS] Failed to fetch voice file ${targetVoice}:`, fetchErr.message || fetchErr);
        const fallbackVoices = _sameBaseFallbackVoiceIds(targetVoice);

        // Candidate order: legacy v1 of the SAME voice+emotion first (identical
        // asset id, just the older pack), then emotion fallbacks in v2, then v1.
        const candidates = [
          { voice: targetVoice, url: directPrimaryUrl },
          { voice: targetVoice, url: `${proxyBase}/models/voices/${targetVoice}.${fileExt}` },
          { voice: targetVoice, url: `${directB2Base}/voices/${targetVoice}.${fileExt}` },
          ...fallbackVoices.flatMap((fv) => [
            { voice: fv, url: `${proxyBase}/models/voices/${POCKET_VOICE_PACK_PATH}${fv}.${fileExt}?rev=${POCKET_VOICE_PACK_REV}` },
            { voice: fv, url: `${directB2Base}/voices/${POCKET_VOICE_PACK_PATH}${fv}.${fileExt}?rev=${POCKET_VOICE_PACK_REV}` },
            { voice: fv, url: `${proxyBase}/models/voices/${fv}.${fileExt}` },
            { voice: fv, url: `${directB2Base}/voices/${fv}.${fileExt}` },
          ]),
        ];

        let lastFallbackError = fetchErr;
        for (const candidate of candidates) {
          try {
            console.log(`[PocketTTS] Attempting fallback voice asset: ${candidate.url}`);
            const fallbackResponse = await fetch(candidate.url);
            if (!fallbackResponse.ok) throw new Error(`HTTP ${fallbackResponse.status}`);
            buffer = await fallbackResponse.arrayBuffer();
            loadedVoice = candidate.voice;
            url = candidate.url;
            console.log(`[PocketTTS] Successfully fell back to: ${candidate.url}`);
            break;
          } catch (fallbackErr) {
            lastFallbackError = fallbackErr;
          }
        }
        if (!buffer) {
          throw new Error(`Pocket TTS load failed completely: ${lastFallbackError.message || lastFallbackError}`);
        }
      }

      if (cache && buffer) {
        try {
          // Store under BOTH the URL the bytes came from and the URL this
          // request started at. Without the second key a fallback asset was
          // written under the fallback URL while the next lookup only ever
          // checked the original — so every paragraph re-ran the whole fetch +
          // candidate chain instead of hitting Cache Storage.
          await cache.put(url, new Response(buffer.slice(0)));
          if (url !== requestedUrl) {
            await cache.put(requestedUrl, new Response(buffer.slice(0)));
          }
          console.log(`[PocketTTS] Saved voice ${loadedVoice} to Cache Storage.`);
        } catch (e) {
          console.warn("Unable to cache Pocket TTS voice", e);
        }
      }
    }

    const voiceState = _parseSafetensors(buffer);
    const registerMsg = { type: 'register_precompiled_voice', voiceName: loadedVoice, voiceState };

    const ready = await _loadPocketEngine();
    if (!ready || ttsWorkers.length === 0) {
      throw new Error("Neural engine not ready");
    }

    // Wait for the workers to confirm loading. Each promise MUST settle: a
    // dropped/renamed ack would otherwise leave the listener attached and this
    // await hanging forever (there is no outer timeout on voice loading, unlike
    // generation), stalling playback. So we bound it with a timeout and always
    // clean up the listener.
    const VOICE_REGISTER_TIMEOUT_MS = 60000;
    const loadPromises = ttsWorkers.map(w => {
      return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          if (settled) return;
          settled = true;
          w.worker.removeEventListener('message', msgHandler);
          clearTimeout(timer);
        };
        const msgHandler = (e) => {
          // 'voice_set' was the reply to the set_voice handler, which nothing
          // posted and which the 2026-09-04 audit removed. Registration answers
          // with voice_encoded.
          if (e.data && e.data.type === 'voice_encoded' && (!e.data.voiceName || e.data.voiceName === loadedVoice)) {
            cleanup();
            resolve();
          } else if (e.data && (e.data.type === 'error' || e.data.type === 'generate_error')) {
            cleanup();
            reject(new Error(e.data.error || 'Voice registration failed'));
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Voice registration timed out for ${loadedVoice}`));
        }, VOICE_REGISTER_TIMEOUT_MS);
        w.worker.addEventListener('message', msgHandler);
        w.worker.postMessage(registerMsg);
      });
    });

    await Promise.all(loadPromises);
    // A worker crash / engine reset / idle release during the awaits above
    // replaced the whole pool, so this registration describes workers that no
    // longer exist. Return the voice for THIS caller but do not memoise it, or
    // the next request would skip loading and dispatch to a worker that was
    // never given the voice.
    if (registryGeneration !== _pocketVoiceRegistryGeneration) {
      console.log(`[PocketTTS] Voice ${loadedVoice} loaded into a retired worker pool; not memoising.`);
      return loadedVoice;
    }
    _encodedPocketVoices.add(loadedVoice);
    // Also mark the voice that was ASKED for as resolved. The early-return at the
    // top of this function tests targetVoice, so when a request fell back to a
    // different asset (a 404 on this emotion state) nothing was ever memoised
    // under targetVoice and every subsequent paragraph re-ran the full fetch →
    // candidate chain → worker re-registration cycle.
    _encodedPocketVoices.add(targetVoice);
    _pocketVoiceFallbacks.set(targetVoice, loadedVoice);
    console.log(`[PocketTTS] Custom voice loaded in workers: ${loadedVoice}`);
    return loadedVoice;
  })();
  _pocketVoiceLoadPromises.set(targetVoice, loadPromise);
  try {
    return await loadPromise;
  } finally {
    _pocketVoiceLoadPromises.delete(targetVoice);
  }
}

// Warm the Cache Storage copies of routed voice assets before a cache job
// needs them, so the first paragraph that routes to a new emotion never blocks
// on a multi-megabyte download mid-job (each emotion state is ~5-6.5MB, which
// on a mobile connection showed up as 10-30s spikes in per-paragraph times).
// Network-only and sequential by design: downloads must not compete with the
// model download or active synthesis for bandwidth. Registration/encoding
// still happens lazily in ensurePocketVoiceLoaded, which matches these URLs.
async function prefetchPocketVoiceAssets(voiceIds = []) {
  const unique = [...new Set((voiceIds || []).map((id) => (
    typeof window.resolvePocketAssetVoiceId === 'function'
      ? window.resolvePocketAssetVoiceId(id)
      : String(id || '').toLowerCase().trim()
  )))].filter(Boolean);
  if (!unique.length) return 0;
  let cache = null;
  try { cache = await caches.open('pocket-voices'); } catch (_) { return 0; }
  const proxyBase = window.PR_PROXY_BASE || window.POCKET_READER_CONFIG?.proxyBase || 'https://pocket-reader-proxy.alpharius67.workers.dev';
  let fetched = 0;
  for (const voiceId of unique) {
    if (_encodedPocketVoices.has(voiceId)) continue;
    const url = `${proxyBase}/models/voices/${POCKET_VOICE_PACK_PATH}${voiceId}.safetensors?rev=${POCKET_VOICE_PACK_REV}`;
    try {
      if (await cache.match(url)) continue;
      const response = await fetch(url);
      if (!response.ok) continue;
      await cache.put(url, response);
      fetched += 1;
    } catch (_) {
      // Leave this voice to the mid-cache fallback chain in ensurePocketVoiceLoaded.
    }
  }
  if (fetched) {
    window.Diagnostics?.log('INFO', 'Pocket voice prefetch complete', { fetched, requested: unique.length });
  }
  return fetched;
}
window.prefetchPocketVoiceAssets = prefetchPocketVoiceAssets;

async function _ensurePocketBackendOptimizedForVoice(voiceName) {
  // Belt and braces with the call-site gates: this ends in
  // ensurePocketVoiceLoaded(), so reaching it on a Kokoro session would load a
  // Pocket voice pack and post register_precompiled_voice to a worker that
  // cannot answer it. There is nothing here for another engine to calibrate.
  if (_resolveActiveEngine() !== 'pocket') return _pocketBackendRuntime;
  const plan = await _preparePocketBackendPlan();
  if (plan.preference === 'wasm' || !plan.eligibility.eligible || plan.calibration) return _pocketBackendRuntime;
  if (_pocketBackendOptimizationPromise) return _pocketBackendOptimizationPromise;

  // Registered BEFORE the async work, not inside the inner promise. The two
  // awaits below can each take tens of seconds -- building the worker pool and
  // downloading a voice pack -- and a teardown during either used to settle
  // nothing at all, because the inner promise had not been constructed yet.
  const generation = _pocketBackendOptimizationGeneration;
  let signalAbort = null;
  const abortSignal = new Promise((_, reject) => { signalAbort = reject; });
  _pocketBackendOptimizationAbort = (reason) => signalAbort(_pocketOptimizationAbortError(reason));
  const stillCurrent = () => {
    if (generation !== _pocketBackendOptimizationGeneration) {
      throw _pocketOptimizationAbortError('The narration engine was reset.');
    }
  };

  const attempt = (async () => {
    const ready = await _loadPocketEngine();
    stillCurrent();
    if (!ready) throw new Error('Pocket TTS must be loaded before backend optimization.');
    const workerObj = ttsWorkers.find((candidate) => candidate.ready);
    if (!workerObj) throw new Error('No Pocket worker is ready for backend optimization.');
    const loadedVoice = await ensurePocketVoiceLoaded(voiceName || `${POCKET_DEFAULT_VOICE}_neutral`);
    stillCurrent();
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        cleanup();
        reject(new Error('Backend optimization timed out.'));
      }, 20 * 60 * 1000);
      const cleanup = () => {
        clearTimeout(timeoutId);
        workerObj.worker.removeEventListener('message', onMessage);
      };
      // The only other way out is a message from THIS worker. Terminate it and
      // the message can never come, leaving the 20-minute timeout as the sole
      // exit -- which is what stranded an engine switch after a stopped cache.
      // The abort now arrives through the race below, so this only has to drop
      // the timer and the listener rather than settle the caller.
      abortSignal.catch(() => {
        cleanup();
        reject(_pocketOptimizationAbortError('The narration engine was reset.'));
      });
      const onMessage = (event) => {
        const data = event.data || {};
        if (data.type === 'calibration_result') {
          cleanup();
          resolve(data.result || _pocketBackendRuntime);
        // calibration_error is unambiguous. The pattern match stays for a bare
        // 'error' from anything calibration itself triggers, which is the only
        // reason it ever existed.
        } else if (data.type === 'calibration_error'
            || (data.type === 'error' && /calibrat|backend|webgpu/i.test(data.error || ''))) {
          cleanup();
          reject(new Error(data.error || 'Backend optimization failed.'));
        }
      };
      workerObj.worker.addEventListener('message', onMessage);
      workerObj.worker.postMessage({ type: 'calibrate_backend', voiceName: loadedVoice });
    });
  })();

  _pocketBackendOptimizationPromise = Promise.race([abortSignal, attempt]).catch((error) => {
    if (_pocketBackendOptimizationGeneration === generation) {
      _pocketBackendOptimizationAbort = null;
    }
    // We aborted it ourselves by tearing the worker down. That says nothing
    // about whether this device can run WebGPU, so pinning the session to WASM
    // here would demote a capable machine for a reason the reader never caused.
    if (error?.code === POCKET_OPTIMIZATION_ABORTED) {
      window.Diagnostics?.log('INFO', 'Pocket backend optimization aborted with the engine', {
        reason: error?.message || 'engine reset',
      });
      return _pocketBackendRuntime;
    }
    Object.assign(_pocketBackendRuntime, {
      selectedBackend: 'wasm', precision: 'int8', modelRevision: POCKET_WASM_MODEL_REVISION,
      gpuResidentStateBytes: 0, rejectionReason: error?.message || String(error),
      graphCapture: false, mimiProvider: 'wasm-threaded', gpuSyncGroupBlocks: 1,
    });
    window.Diagnostics?.log('WARN', 'Pocket backend optimization retained WASM', { reason: _pocketBackendRuntime.rejectionReason });
    return _pocketBackendRuntime;
  }).then((result) => {
    if (_pocketBackendOptimizationGeneration === generation) {
      _pocketBackendOptimizationAbort = null;
    }
    return result;
  });
  return _pocketBackendOptimizationPromise;
}

window.ensurePocketBackendOptimized = _ensurePocketBackendOptimizedForVoice;

// Field crash, iPhone 13 (4 GB), 2026-08-22: caching died at paragraph 20 and
// again at 41 — exactly the every-20-paragraph worker recycle.
//
// This function was declared async but contained no await, so it returned
// synchronously. worker.terminate() only REQUESTS teardown; it does not wait
// for WebKit to reclaim the worker's WASM heap, and that heap is holding the
// full ~126 MB model set. _maybeRecyclePocketEngine then called
// _loadPocketEngine() on the very next line, which downloads and creates a
// second full set. For a moment the device is asked to hold both — roughly
// 250 MB — and on a 4 GB iPhone that is the kill.
//
// Yielding lets the terminated worker actually go away first. Two macrotasks
// plus a short settle on constrained devices costs a fraction of a second
// against a recycle that only happens every twenty paragraphs, and it is the
// difference between a reload and a crash.
async function _resetPocketEngineForBackend() {
  const hadWorkers = ttsWorkers.length > 0;
  ttsWorkers.forEach((worker) => worker?.worker?.terminate());
  ttsWorkers = [];
  Object.values(ttsQueue).forEach((entry) => {
    try { entry.reject(new Error('Pocket backend reset')); } catch (_) {}
  });
  ttsQueue = {};
  _resetPocketVoiceRegistry();
  _pocketBackendPlanPromise = null;
  _abortPocketBackendOptimization('The narration engine was reset.');
  _setNeuralState('idle');
  loadedVoiceEngine = null;
  if (hadWorkers) {
    // Drop the references above out of scope for the collector, then give the
    // terminated worker's heap a real chance to be reclaimed before anything
    // allocates again. Published so a caller that did not await this still
    // cannot race a fresh engine load past it.
    _pocketResetPromise = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const settleMs = window.isPocketDeviceMemorySafeMode?.() !== false ? 250 : 0;
      if (settleMs) await new Promise((resolve) => setTimeout(resolve, settleMs));
    })().finally(() => { _pocketResetPromise = null; });
    await _pocketResetPromise;
  }
}
// The buffer_manager.js caching circuit breaker recovers from repeated
// consecutive failures by calling this — it must be reachable from window
// since buffer_manager runs in its own module scope.
window._resetPocketEngineForBackend = _resetPocketEngineForBackend;

// Prepare the bounded two-worker pool immediately before a cache job. If live
// playback previously loaded a one-worker engine, reload from the browser's
// model cache so the cache job can use the measured parallel path. Never reset
// while synthesis is active.
window.preparePocketCacheWorkerPool = async function preparePocketCacheWorkerPool() {
  const recommended = await _recommendedPocketCacheWorkers(_pocketBackendRuntime);
  const readyCount = ttsWorkers.filter((worker) => worker?.ready).length;
  if (recommended > readyCount && neuralState === 'ready' && !(window._pocketActiveSynthesis > 0)) {
    await _resetPocketEngineForBackend();
  }
  if (neuralState !== 'ready') await _loadPocketEngine();
  const available = Math.max(1, ttsWorkers.filter((worker) => worker?.ready).length);
  _pocketBackendRuntime.cacheWorkerCount = Math.min(recommended, available);
  return _pocketBackendRuntime.cacheWorkerCount;
};

// Release model memory after caching. Desktops retain one warm worker; iOS and
// constrained devices terminate the entire worker so the browser can reclaim
// its WASM arena, model weights, transient tensors, and voice states together.
window.trimPocketCacheWorkerPool = function trimPocketCacheWorkerPool() {
  if ((window._pocketActiveSynthesis || 0) > 0) return ttsWorkers.length;
  if (window.isPocketDeviceMemorySafeMode?.() !== false) {
    const retired = ttsWorkers.splice(0);
    retired.forEach((worker) => worker?.worker?.terminate());
    Object.values(ttsQueue).forEach((entry) => {
      try { entry.reject(new Error('Pocket memory-safe cache session released')); } catch (_) {}
    });
    ttsQueue = {};
    _resetPocketVoiceRegistry();
    _abortPocketBackendOptimization('The narration engine was reset.');
    _pocketBackendRuntime.cacheWorkerCount = 0;
    _setNeuralState('idle');
    loadedVoiceEngine = null;
    return 0;
  }
  if (ttsWorkers.length <= 1) return ttsWorkers.length;
  const retired = ttsWorkers.splice(1);
  retired.forEach((worker) => worker?.worker?.terminate());
  _pocketBackendRuntime.cacheWorkerCount = 1;
  return ttsWorkers.length;
};

// ── Idle model-memory reclaim ────────────────────────────────────────────────
// A warm TTS worker keeps the ONNX models resident (hundreds of MB of WASM).
// After caching, trimPocketCacheWorkerPool already releases them on memory-safe
// devices, but nothing released them after plain listening. When playback stops
// and no cache job is running, release the worker+models after a few idle
// minutes to reclaim that memory; the next narration reloads the engine (a
// one-time few-second warm-up). Any synthesis cancels the pending release, so an
// active session is never torn down.
const POCKET_IDLE_RELEASE_MS = 180000;
let _pocketIdleReleaseTimer = null;

function _cancelWorkerIdleRelease() {
  if (_pocketIdleReleaseTimer) { clearTimeout(_pocketIdleReleaseTimer); _pocketIdleReleaseTimer = null; }
}

function _releaseIdlePocketWorkers() {
  _pocketIdleReleaseTimer = null;
  // Re-check every idle guard at fire time — state may have changed in the wait.
  if (window.isPlaying) return;
  if (window.BufferManager?.isActive || window.BufferManager?.paused) return;
  if ((window._pocketActiveSynthesis || 0) > 0) return;
  if (!ttsWorkers.length) return;
  const retired = ttsWorkers.splice(0);
  retired.forEach((worker) => { try { worker?.worker?.terminate(); } catch (_) {} });
  Object.values(ttsQueue).forEach((entry) => {
    try { entry.reject(new Error('Pocket engine released after idle')); } catch (_) {}
  });
  ttsQueue = {};
  _resetPocketVoiceRegistry();
  _abortPocketBackendOptimization('The narration engine was reset.');
  _pocketBackendRuntime.cacheWorkerCount = 0;
  _setNeuralState('idle');
  loadedVoiceEngine = null;
  window.Diagnostics?.log('INFO', 'Pocket TTS engine released after idle to reclaim model memory');
}

function _scheduleWorkerIdleRelease() {
  _cancelWorkerIdleRelease();
  if (!ttsWorkers.length) return;
  if (window.BufferManager?.isActive || window.BufferManager?.paused) return;
  _pocketIdleReleaseTimer = setTimeout(_releaseIdlePocketWorkers, POCKET_IDLE_RELEASE_MS);
}

window.rerunPocketBackendOptimization = async function rerunPocketBackendOptimization() {
  clearPocketCalibrations(localStorage);
  clearWebGpuDemotion(localStorage, _pocketBackendContext || {
    browserMajor: browserMajorVersion(),
    isolated: window.crossOriginIsolated === true,
    platform: detectMobilePlatform(navigator.userAgent || ''),
    userAgent: navigator.userAgent || '',
  });
  _pocketCalibration = null;
  _pocketGpuFailureCount = 0;
  await _resetPocketEngineForBackend();
  const voice = window.userProfile?.settings?.pocketVoice || POCKET_DEFAULT_VOICE;
  return _ensurePocketBackendOptimizedForVoice(voice);
};

window.applyPocketBackendPreference = async function applyPocketBackendPreference() {
  await _resetPocketEngineForBackend();
  return _preparePocketBackendPlan(true);
};

window.clearPocketGpuAssets = async function clearPocketGpuAssets() {
  clearPocketCalibrations(localStorage);
  _pocketCalibration = null;
  if ('caches' in window) {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => /pocket.*(?:model|webgpu|onnx)/i.test(name)).map((name) => caches.delete(name)));
  }
  await _resetPocketEngineForBackend();
  return true;
};

function _countPromptWords(text) {
  return (String(text || '').match(/[A-Za-z0-9']+/g) || []).length;
}

function _explicitPauseSeconds(text) {
  let total = 0;
  const re = /\[(\d+(?:\.\d+)?)\s*s\]/gi;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    const sec = Number(match[1]);
    if (Number.isFinite(sec)) total += Math.max(0.05, Math.min(30, sec));
  }
  return total;
}

function _hasRepeatedAudioPattern(samples, sampleRate) {
  const windowSize = Math.max(1024, Math.floor((Number(sampleRate) || 24000) * 0.25));
  if (!samples || samples.length < windowSize * 6) return false;
  let prev = null;
  let prevRms = 0;
  let repeated = 0;
  for (let start = 0; start + windowSize <= samples.length; start += windowSize) {
    let sum = 0;
    for (let i = 0; i < windowSize; i++) {
      const sample = samples[start + i] || 0;
      sum += sample * sample;
    }
    const rms = Math.sqrt(sum / windowSize);
    if (prev && rms > 0.018 && prevRms > 0.018) {
      let diff = 0;
      for (let i = 0; i < windowSize; i += 16) {
        diff += Math.abs((samples[start + i] || 0) - (prev[i] || 0));
      }
      const normalizedDiff = diff / ((windowSize / 16) * Math.max(rms, prevRms, 0.001));
      repeated = normalizedDiff < 0.08 ? repeated + 1 : 0;
      if (repeated >= 4) return true;
    }
    prev = samples.subarray(start, start + windowSize);
    prevRms = rms;
  }
  return false;
}

// ── Repeated-speech guard ────────────────────────────────────────────────────
//
// _hasRepeatedAudioPattern above catches a STUCK decoder: adjacent 0.25s windows
// that are near sample-identical, i.e. a frozen frame buzzing. It cannot catch
// the thing a reader actually reported ("words will be repeated every few
// paragraphs"), because a repeated word is re-synthesized — same phonemes, new
// samples, not phase-aligned, and usually shorter than the 1.25s of consecutive
// identity that detector needs.
//
// The first version of this correlated the log-energy envelope alone, and the
// false-positive tests killed it: an envelope is periodic at the SYLLABLE rate,
// so evenly-paced speech correlates ~1.0 at every integer multiple of that
// period. Energy cannot tell "taking me in, taking me in" from any six
// equally-stressed syllables.
//
// What distinguishes them is SPECTRUM. A repeated word repeats its phonemes, so
// its band-energy pattern repeats; different words at the same rhythm do not
// (a vowel and a sibilant are nothing alike across bands). So the feature here
// is a 4-band log-energy vector per frame, and the search looks for a lag where
// the whole vector sequence matches — a coarse self-similarity matrix peak.
//
// Bands come from three cascaded one-pole low-passes differenced against each
// other: O(n), no FFT, and enough resolution to separate voiced energy from
// fricative energy, which is all this needs.
const REPEAT_ENVELOPE_HOP_SEC = 0.02;
const REPEAT_MIN_LAG_SEC = 0.36;
const REPEAT_MAX_LAG_SEC = 1.60;
const REPEAT_MIN_CYCLES = 3;
const REPEAT_CORRELATION = 0.93;
const REPEAT_BAND_HZ = [500, 1500, 4000];

// Per-frame 4-band log energies, flattened as [frame0band0..3, frame1band0..3, ...].
function _speechBandFeatures(samples, sampleRate) {
  const hop = Math.max(1, Math.floor(sampleRate * REPEAT_ENVELOPE_HOP_SEC));
  const frames = Math.floor(samples.length / hop);
  if (frames < 8) return null;

  const bands = REPEAT_BAND_HZ.length + 1;
  const coefficients = REPEAT_BAND_HZ.map((hz) => {
    const rc = 1 / (2 * Math.PI * hz);
    return (1 / sampleRate) / (rc + 1 / sampleRate);
  });

  const features = new Float32Array(frames * bands);
  const lp = new Float64Array(REPEAT_BAND_HZ.length);
  const sums = new Float64Array(bands);

  for (let f = 0; f < frames; f++) {
    sums.fill(0);
    const start = f * hop;
    for (let i = 0; i < hop; i++) {
      const x = samples[start + i] || 0;
      let previous = 0;
      for (let b = 0; b < REPEAT_BAND_HZ.length; b++) {
        lp[b] += coefficients[b] * (x - lp[b]);
        const value = lp[b] - previous;   // band-pass = difference of low-passes
        sums[b] += value * value;
        previous = lp[b];
      }
      const top = x - previous;           // everything above the last cutoff
      sums[bands - 1] += top * top;
    }
    for (let b = 0; b < bands; b++) {
      // Log energy: speech dynamics are multiplicative, and a linear scale lets
      // one loud syllable dominate the correlation.
      features[f * bands + b] = Math.log(Math.sqrt(sums[b] / hop) + 1e-6);
    }
  }
  return { features, frames, bands };
}

function _hasRepeatedSpeechSegment(samples, sampleRate) {
  const sr = Number(sampleRate) || 24000;
  const built = _speechBandFeatures(samples, sr);
  if (!built) return false;
  const { features, frames, bands } = built;

  // Zero-mean each band independently, so the correlation measures pattern
  // rather than the voice's fixed spectral tilt (which is identical everywhere
  // and would otherwise push every lag toward 1.0).
  for (let b = 0; b < bands; b++) {
    let mean = 0;
    for (let f = 0; f < frames; f++) mean += features[f * bands + b];
    mean /= frames;
    for (let f = 0; f < frames; f++) features[f * bands + b] -= mean;
  }

  let variance = 0;
  for (let i = 0; i < features.length; i++) variance += features[i] * features[i];
  variance /= features.length;
  // Silence or a constant tone has no pattern to match, and is already covered
  // by the rms and silence checks above.
  if (variance < 1e-4) return false;

  const framesPerSec = 1 / REPEAT_ENVELOPE_HOP_SEC;
  const minLag = Math.floor(REPEAT_MIN_LAG_SEC * framesPerSec);
  const maxLag = Math.floor(REPEAT_MAX_LAG_SEC * framesPerSec);

  for (let lag = minLag; lag <= maxLag; lag++) {
    // Require the pattern to actually repeat, not merely echo once.
    if (lag * REPEAT_MIN_CYCLES > frames) break;
    const overlap = frames - lag;
    if (overlap < lag * (REPEAT_MIN_CYCLES - 1)) continue;

    let dot = 0;
    let energyA = 0;
    let energyB = 0;
    const span = overlap * bands;
    for (let i = 0; i < span; i++) {
      const a = features[i];
      const b = features[i + lag * bands];
      dot += a * b;
      energyA += a * a;
      energyB += b * b;
    }
    if (energyA < 1e-6 || energyB < 1e-6) continue;
    if (dot / Math.sqrt(energyA * energyB) >= REPEAT_CORRELATION) return true;
  }
  return false;
}

// ── Pitch-consistency guard ──────────────────────────────────────────────────
// The flow-LM occasionally renders a chunk noticeably higher/lower pitched than
// the rest of the same voice state ("the narrator suddenly went up an octave").
// None of the energy/duration checks catch that, so we estimate a median F0 per
// rendered chunk (autocorrelation over voiced frames) and compare it against a
// rolling per-asset baseline. Deviation beyond ~4 semitones flags the render,
// which sends it through the identity-preserving retry.
const _pocketPitchBaselines = new Map(); // assetVoice -> recent median F0s

function _estimateMedianPitchHz(samples, sampleRate) {
  // Downsample x2 by pair-averaging: halves autocorrelation cost, keeps <6kHz.
  const sr = sampleRate / 2;
  const n = Math.min(Math.floor(samples.length / 2), Math.floor(sr * 15)); // cap 15s
  if (n < sr * 0.5) return null;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = (samples[2 * i] + samples[2 * i + 1]) * 0.5;

  const win = Math.floor(sr * 0.03);        // 30ms analysis window
  const hop = Math.floor(sr * 0.06);        // 60ms hop
  const minLag = Math.floor(sr / 400);      // 400 Hz ceiling
  const maxLag = Math.floor(sr / 60);       // 60 Hz floor
  const pitches = [];

  for (let start = 0; start + win + maxLag < n && pitches.length < 40; start += hop) {
    let energy = 0;
    for (let i = 0; i < win; i++) energy += x[start + i] * x[start + i];
    const rms = Math.sqrt(energy / win);
    if (rms < 0.01) continue; // unvoiced/quiet frame

    let bestLag = 0;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let corr = 0;
      let e2 = 0;
      for (let i = 0; i < win; i++) {
        corr += x[start + i] * x[start + i + lag];
        e2 += x[start + i + lag] * x[start + i + lag];
      }
      const norm = Math.sqrt(energy * e2) || 1;
      const score = corr / norm;
      if (score > bestCorr) {
        bestCorr = score;
        bestLag = lag;
      }
    }
    if (bestCorr > 0.5 && bestLag > 0) pitches.push(sr / bestLag);
  }

  if (pitches.length < 5) return null; // not enough voiced evidence
  pitches.sort((a, b) => a - b);
  return pitches[Math.floor(pitches.length / 2)];
}

function _pitchBaselineFor(assetVoice) {
  const history = _pocketPitchBaselines.get(assetVoice);
  if (!history || history.length < 3) return null;
  const sorted = [...history].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function _recordPitchSample(assetVoice, pitchHz) {
  if (!assetVoice || !pitchHz) return;
  if (_pocketPitchBaselines.size > 32) _pocketPitchBaselines.clear();
  const history = _pocketPitchBaselines.get(assetVoice) || [];
  history.push(pitchHz);
  if (history.length > 8) history.shift();
  _pocketPitchBaselines.set(assetVoice, history);
}

function _inspectPocketAudioQuality(result, text, assetVoice = null) {
  const samples = result?.audio;
  const sampleRate = Number(result?.sampleRate) || 24000;
  const reasons = [];
  let fatal = false;
  if (!samples || !samples.length) {
    return { ok: false, fatal: true, retryable: true, reasons: ['empty output'], stats: { durationSec: 0, rms: 0, peak: 0 } };
  }

  let sumSq = 0;
  let peak = 0;
  let clipped = 0;
  let silent = 0;
  let invalid = 0;
  const silenceThreshold = 0.0008;
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i];
    if (!Number.isFinite(value)) {
      invalid++;
      continue;
    }
    const abs = Math.abs(value);
    peak = Math.max(peak, abs);
    sumSq += value * value;
    if (abs >= 0.995) clipped++;
    if (abs < silenceThreshold) silent++;
  }

  if (invalid) {
    fatal = true;
    reasons.push('invalid samples');
  }

  const durationSec = samples.length / sampleRate;
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length - invalid));
  const clipRatio = clipped / samples.length;
  const silenceRatio = silent / samples.length;
  const wordCount = _countPromptWords(text);
  const explicitPause = _explicitPauseSeconds(text) + POCKET_PARAGRAPH_PAUSE_SEC;
  const minDuration = Math.max(0.35, (wordCount / 340) * 60 + explicitPause * 0.35);
  const maxDuration = Math.max(3.5, (wordCount / 70) * 60 + explicitPause + 3);

  if (rms < 0.0012) {
    fatal = true;
    reasons.push('very low rms');
  }
  if (durationSec < minDuration) {
    fatal = true;
    reasons.push('duration too short');
  }
  if (durationSec > maxDuration) reasons.push('duration too long');
  // The worker hit its frame budget without the model ever reaching end of
  // speech: the chunk was cut mid-word (heard as a clipped sentence ending) or
  // was running away. The worker always knew; this verdict used to be
  // telemetry only, so the guard waved the paragraph through. A re-roll at a
  // cooler temperature is what fixes a runaway.
  if (Number(result?.telemetry?.frameBudgetStops) > 0) {
    fatal = true;
    reasons.push('frame budget cut');
  }
  if (clipRatio > 0.005) reasons.push('clipping');
  if (durationSec > 1.2 && silenceRatio > 0.82) {
    fatal = true;
    reasons.push('excessive silence');
  }
  if (_hasRepeatedAudioPattern(samples, sampleRate)) {
    fatal = true;
    reasons.push('repeated pattern');
  }
  if (!fatal && durationSec > 1.2 && _hasRepeatedSpeechSegment(samples, sampleRate)) {
    fatal = true;
    reasons.push('repeated speech');
  }

  // Pitch consistency vs the rolling baseline for this exact voice asset.
  // Baselines are per {voice}_{emotion} so legitimate emotional pitch ranges
  // never trip the check — only the same state rendering off-baseline does.
  let pitchHz = null;
  let pitchBaseHz = null;
  if (assetVoice && !fatal && durationSec > 0.8) {
    pitchHz = _estimateMedianPitchHz(samples, sampleRate);
    pitchBaseHz = _pitchBaselineFor(assetVoice);
    if (pitchHz && pitchBaseHz) {
      const deviation = Math.abs(pitchHz - pitchBaseHz) / pitchBaseHz;
      // Questions and emphatic delivery legitimately raise median pitch ~3-5
      // semitones (26-42% deviation), so the original 0.28 (~4 semitone) FATAL
      // cut rejected ordinary dialogue lines.
      //
      // That got relaxed to 0.50 for a reason that no longer holds: back then
      // seeding was deterministic, so a rejected paragraph failed every
      // identical retry and was permanently SKIPPED, leaving a gap in the story.
      // Retries now re-roll the noise and sample cooler, and an all-attempts
      // failure keeps the least-bad render instead of dropping the paragraph —
      // so a false positive costs one re-render, not a hole in the book. 0.40
      // (~6 semitones) is back inside the range where the reported "high pitched
      // and/or distorted" quotes actually live, while still clearing an
      // emphatic question.
      if (deviation > 0.40) {
        fatal = true;
        reasons.push('pitch shift'); // extreme (~7+ semitones) — genuine artifact
      } else if (deviation > 0.30) {
        reasons.push('pitch drift'); // soft: natural question/emphasis range
      }
    }
    // Feed the baseline only with renders that passed every check, so a rogue
    // high-pitch chunk can never drag the baseline toward itself.
    if (pitchHz && reasons.length === 0) _recordPitchSample(assetVoice, pitchHz);
  }

  return {
    ok: reasons.length === 0,
    fatal,
    retryable: reasons.length > 0,
    reasons,
    stats: {
      durationSec: Number(durationSec.toFixed(2)),
      rms: Number(rms.toFixed(5)),
      peak: Number(peak.toFixed(4)),
      clipRatio: Number(clipRatio.toFixed(5)),
      silenceRatio: Number(silenceRatio.toFixed(3)),
      wordCount,
      minDuration: Number(minDuration.toFixed(2)),
      maxDuration: Number(maxDuration.toFixed(2)),
      pitchHz: pitchHz ? Number(pitchHz.toFixed(1)) : null,
      pitchBaseHz: pitchBaseHz ? Number(pitchBaseHz.toFixed(1)) : null,
    },
  };
}

// How many re-renders a fatally-flagged paragraph gets before we keep the
// least-bad one. Each costs wall time, but each also re-rolls the noise and
// samples cooler, so the odds of a clean take compound; three attempts after
// the first is where the added latency stops buying much.
const POCKET_MAX_QUALITY_RETRIES = 3;

// How bad each rejection reason is, for choosing between attempts that all
// failed. Ordered by how audible the defect is over a long listen: a looping or
// garbled render is unlistenable, whereas an over-long chunk or mild clipping is
// merely imperfect.
const POCKET_QUALITY_REASON_WEIGHT = {
  'empty output': 100,
  'invalid samples': 90,
  'repeated pattern': 80,
  'repeated speech': 75,
  'very low rms': 70,
  'excessive silence': 60,
  'pitch shift': 50,
  'duration too short': 40,
  'duration too long': 20,
  'pitch drift': 15,
  clipping: 10,
};

function _pocketQualityPenalty(quality) {
  const reasons = quality?.reasons || [];
  let penalty = 0;
  for (const reason of reasons) {
    penalty += POCKET_QUALITY_REASON_WEIGHT[String(reason)] ?? 25;
  }
  return penalty;
}

// The attempt a listener would least mind hearing. Renders with no audio can
// never win, because there is nothing to play.
function _leastBadPocketAttempt(attempts) {
  const playable = attempts.filter((a) => a?.result?.audio?.length);
  const pool = playable.length ? playable : attempts;
  return pool.reduce((best, attempt) => (
    _pocketQualityPenalty(attempt.quality) < _pocketQualityPenalty(best.quality) ? attempt : best
  ), pool[0]);
}

function _selectReadyPocketWorker() {
  let bestWorker = ttsWorkers.find((worker) => worker.ready);
  if (!bestWorker) throw new Error('No workers ready');
  for (const worker of ttsWorkers) {
    if (worker.ready && worker.activeTasks < bestWorker.activeTasks) bestWorker = worker;
  }
  return bestWorker;
}

async function _runPocketWorkerGeneration(workerObj, text, workerVoice, opts, handlers = {}) {
  const id = ttsMsgId++;
  const pending = new Promise((resolve, reject) => {
    ttsQueue[id] = { resolve, reject, onSegment: handlers.onSegment || null };
  });
  workerObj.activeTasks++;
  workerObj.worker.postMessage({
    type: 'generate',
    id,
    text,
    voice: workerVoice,
    isPriority: !!window._playPriority,
    opts,
  });

  // Foreground zombie-worker detection stays fast while still scaling
  // adaptively for longer paragraphs on mobile WASM so long multi-sentence
  // paragraphs (80–140s on phone CPUs) are not prematurely killed by a static ceiling.
  // A backgrounded/locked session gets a patient budget (10 min): synthesis
  // can legitimately run several times slower once the OS deprioritizes a
  // backgrounded tab/PWA. The budget is re-read live on every poll so a session
  // that backgrounds mid-generation gets the patient budget.
  const FOREGROUND_TIMEOUT_MS = 60000;
  const BACKGROUND_TIMEOUT_MS = 600000;
  const POLL_MS = 5000;
  const _words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  const _chars = String(text || '').trim().length;
  const _isMobile = isMobileLikePlatform(navigator.userAgent || '');
  const _estAudioSec = Math.max(4, Math.max(_words * 0.45, _chars / 16));
  // Adaptive foreground ceiling: 60s base, scaling up to 240s for long paragraphs
  const adaptiveForegroundMs = Math.max(
    FOREGROUND_TIMEOUT_MS,
    Math.min(240000, Math.round(_estAudioSec * (_isMobile ? 3600 : 2200)) + 30000)
  );
  const currentTimeoutMs = () => (typeof document !== 'undefined' && document.hidden)
    ? BACKGROUND_TIMEOUT_MS : adaptiveForegroundMs;
  let timerObj = null;
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        let start = Date.now();
        let lastTick = start;
        // The budget is for RENDERING, and every worker now runs one job at a
        // time, so a job can wait behind another before it starts. Counting
        // that wait meant a cache paragraph queued behind a slow playback render
        // could time out without ever having run -- and the cancel that follows
        // is exactly what a worker must not misapply to the render it waited on.
        //
        // Restarting the clock is not enough on its own. The render budget is
        // sized to THIS job's text, and what it waits behind is sized to
        // something else: a 100-character cache job gets ~60s on a phone, and
        // the playback paragraph ahead of it can take 90s+. So until the worker
        // says the job has started, the only failure worth detecting is a dead
        // worker, and that gets the patient budget. The render budget applies
        // from the moment rendering begins.
        //
        // This matters beyond one lost paragraph: a timeout routes through the
        // quality guard's retry, which resets the engine -- and that tears down
        // the render the job was waiting behind.
        let started = false;
        if (ttsQueue[id]) ttsQueue[id].onStarted = () => { started = true; start = Date.now(); };
        const budgetMs = () => (started
          ? currentTimeoutMs()
          : Math.max(currentTimeoutMs(), BACKGROUND_TIMEOUT_MS));
        const check = () => {
          const now = Date.now();
          const sinceLastTick = now - lastTick;
          lastTick = now;
          // A tick firing much later than its poll interval means the JS event
          // loop itself was suspended (OS/tab freeze), not that the worker is
          // slow — adjust start time so suspended time is not counted against
          // the budget.
          if (sinceLastTick > POLL_MS + 10000) {
            console.log('[Timeout] System sleep or background suspension detected. Rescheduling worker timeout.');
            start += (sinceLastTick - POLL_MS);
            timerObj = setTimeout(check, POLL_MS);
            return;
          }
          const elapsed = now - start;
          const timeoutMs = budgetMs();
          if (elapsed >= timeoutMs) {
            try {
              workerObj?.worker?.postMessage({ type: 'cancel_generation', id });
            } catch (_) {}
            reject(new Error(`TTS worker timeout after ${Math.round(elapsed / 1000)}s${started ? '' : ' (never started)'}`));
            return;
          }
          timerObj = setTimeout(check, Math.min(POLL_MS, timeoutMs - elapsed));
        };
        timerObj = setTimeout(check, Math.min(POLL_MS, budgetMs()));
      }),
    ]);
  } finally {
    if (timerObj) clearTimeout(timerObj);
    delete ttsQueue[id];
    if (workerObj) workerObj.activeTasks = Math.max(0, workerObj.activeTasks - 1);
  }
}

function _recordPocketTtsCalibrationFromTelemetry(telemetry) {
  if (_pocketTtsCalibrationRecorded) return;
  recordPocketTtsCalibration(localStorage, {
    initializationSucceeded: true,
    initializationMs: _pocketInitializationMs,
    realTimeFactor: telemetry?.realTimeFactor,
    interrupted: false,
  });
  _pocketTtsCalibrationRecorded = true;
}

// Voice registration and backend calibration are POCKET-ONLY, and running them
// for another engine is not merely wasteful -- it is fatal.
//
// ensurePocketVoiceLoaded() resolves whatever it is given through
// resolvePocketAssetVoiceId(), which answers donald_malone_neutral for any id
// it does not recognise. A Kokoro voice ('af_heart') is exactly such an id, so
// every Kokoro paragraph downloaded a ~5-6 MB Pocket .safetensors and posted
// register_precompiled_voice to a worker whose onmessage handles four types and
// not that one. No ack ever came, the 60s registration timeout rejected, and
// the caller saw a fatal quality failure -- twice, because generateChunk takes
// one quality retry. Playback then stopped with "The neural engine couldn't
// produce audio" and caching with "Neural engine failed".
//
// Kokoro fetches its own voices/{id}.bin inside generate(), so the correct
// preparation for it is none: hand the worker the id the route already holds.
// This is the same 'pocket'-means-neural slip the engine gates fixed, one layer
// down, and it is gated on route.engine rather than a fresh
// _resolveActiveEngine() call so the decision matches the route being run.
async function _generatePocketAttempt(workerObj, text, route, retryLevel = 0, handlers = {}) {
  let workerVoice = route.voiceId;
  try {
    if (route.engine === 'pocket') {
      workerVoice = await ensurePocketVoiceLoaded(route.voiceId);
      await _ensurePocketBackendOptimizedForVoice(workerVoice);
    }
    const opts = _buildPocketProsodyOpts(workerVoice, {
      paragraphEmotion: route.emotion,
      retryLevel,
    });
    if (handlers.onSegment) opts.streamSegments = true;
    // Select after all asynchronous voice/backend preparation. If two cache
    // loops arrive together, the first dispatch increments activeTasks before
    // the second selects, so work is actually distributed across the pool.
    const dispatchWorker = workerObj || _selectReadyPocketWorker();
    const result = await _runPocketWorkerGeneration(dispatchWorker, text, workerVoice, opts, handlers);
    const qualityStartedAt = performance.now();
    // The pitch baseline is kept per voice AND delivery emotion. Every emotion
    // renders through the same neutral reference file, so keying it on the file
    // (workerVoice) pooled happy, worried and neutral paragraphs into one
    // history: ordinary emotional pitch read as drift, and dragged the neutral
    // baseline with it. (Idea from the benchmark session's seed study.)
    const pitchKey = route?.engine === 'pocket' && route.baseVoice
      ? `${route.baseVoice}_${route.emotion || 'neutral'}`
      : workerVoice;
    const quality = _inspectPocketAudioQuality(result, text, pitchKey);
    if (result?.telemetry) result.telemetry.qualityCheckMs = Math.round(performance.now() - qualityStartedAt);
    return { result, quality, workerVoice, opts, route, error: null };
  } catch (err) {
    // A yield is not a bad render: the worker stood this cache job down so the
    // paragraph the listener is waiting on could go first. Converting it into a
    // fatal quality result made buffer_manager treat it as a quality failure
    // (failCount = 3) and SKIP the paragraph, which then stalled playback when
    // the reader reached it, and fed the drift guard a failure that never
    // happened. It must reach the cache loop as the error it is, so the
    // existing yield requeue (its own counter) handles it.
    if (_isNarrationYield(err)) throw err;
    return {
      result: null,
      quality: { ok: false, fatal: true, retryable: true, reasons: [err?.message || String(err)], stats: { durationSec: 0, rms: 0, peak: 0 } },
      workerVoice,
      opts: null,
      route,
      error: err,
    };
  }
}

// Posted by both workers when a priority (playback) job preempts a cache job.
// Must match pocket_worker.js / kokoro_worker.js and buffer_manager.js exactly.
const NARRATION_YIELD_MESSAGE = 'Narration cache yielded to playback';
function _isNarrationYield(err) {
  return err?.message === NARRATION_YIELD_MESSAGE;
}

// Which engine actually produced a render, for the diagnostic log.
//
// Every neural synthesis was logged as "Pocket synth" whatever engine ran it,
// because this file grew up Pocket-only and the label was never revisited when
// Kokoro and Kitten arrived. That is not cosmetic: it is the field report
// saying "Pocket TTS is slow" about a phone that resolved to Kokoro at startup
// and has never loaded a Pocket model, and it is a Kokoro voice-loading failure
// filed under "Pocket synth quality guard". Two separate investigations in one
// day started from the wrong engine because of this line.
function _synthEngineLabel() {
  const engine = _resolveActiveEngine();
  if (engine === 'kokoro') return 'Kokoro';
  return 'Pocket';
}

function _logPocketQuality(level, message, attempt, extra = {}) {
  if (!window.Diagnostics) return;
  const quality = attempt?.quality || {};
  window.Diagnostics.log(level, message, {
    engine: _resolveActiveEngine(),
    voice: attempt?.route?.voiceId,
    baseVoice: attempt?.route?.baseVoice,
    emotion: attempt?.route?.emotion,
    retryOf: attempt?.route?.retryOf || null,
    temperature: attempt?.opts?.temperature,
    artifactGuardVersion: POCKET_ARTIFACT_GUARD_VERSION,
    pauseProfileVersion: POCKET_PAUSE_PROFILE_VERSION,
    paragraphPauseSec: POCKET_PARAGRAPH_PAUSE_SEC,
    qualityReason: (quality.reasons || []).join(', '),
    ...(quality.stats || {}),
    ...extra,
  });
}

// A reset in flight. _resetPocketEngineForBackend clears state synchronously but
// then waits for the terminated worker's heap to be reclaimed; anything that
// loads an engine must wait for that, or an engine switch followed immediately
// by Play allocates a second full model set on top of the first.
let _pocketResetPromise = null;
let _pocketRecyclePromise = null;
async function _maybeRecyclePocketEngine() {
  if (_pocketRecyclePromise) {
    await _pocketRecyclePromise;
    return true;
  }
  // POCKET ONLY. The drift this exists to clear is autoregressive: ONNX Runtime
  // state accumulating across frames until the voice starts hallucinating,
  // reported at roughly paragraph 25-30. Kokoro is one forward pass with no KV
  // cache -- which is exactly why the ORT arena guard Pocket needs was measured
  // as a no-op there (592 vs 594 MB, 356.6 vs 354.7 MB) and left out -- and its
  // memory is flat from paragraph 5 to 30. There is no accumulating state for a
  // recycle to clear.
  //
  // Running it anyway cost every Kokoro device a full teardown, ORT re-import
  // and 86 MB session rebuild once per 20 paragraphs, for nothing. It only
  // started happening when Kokoro could first synthesize past its opening
  // paragraph; before that no session ever survived to 20.
  if (_resolveActiveEngine() !== 'pocket') return false;
  window._pocketParagraphCount = (window._pocketParagraphCount || 0) + 1;
  const recycleEvery = _pocketBackendRuntime?.selectedBackend === 'webgpu' ? 60 : 20;
  if (window._pocketParagraphCount < recycleEvery) return false;
  // Never on the live path while there is any headroom. A recycle is a full
  // teardown, session rebuild and voice re-registration -- seconds of silence
  // in the middle of a chapter when it lands on the paragraph the listener is
  // waiting for. The next cache-ahead render (nobody is waiting on it) takes it
  // instead; only a session that has gone a whole second interval without one
  // recycles on the live path, because the drift it clears is worse.
  if (window._playPriority === true && window._pocketParagraphCount < recycleEvery * 2) return false;
  // A second cache worker or live request may still own the shared engine.
  // Leave the threshold armed and let the next idle request perform the reset.
  if ((window._pocketActiveSynthesis || 0) > 0) return false;

  window._pocketParagraphCount = 0;
  _pocketRecyclePromise = (async () => {
    window.Diagnostics?.log('INFO', 'Recycling Pocket TTS worker session to maintain pristine audio quality', {
      every: recycleEvery,
      backend: _pocketBackendRuntime?.selectedBackend,
    });
    await _resetPocketEngineForBackend();
    await _loadPocketEngine();
  })().catch((error) => {
    window.Diagnostics?.log('WARN', 'Pocket TTS worker recycle deferred after reset failure', {
      reason: error?.message || String(error),
    });
  }).finally(() => {
    _pocketRecyclePromise = null;
  });
  await _pocketRecyclePromise;
  return true;
}

// Live generator with one quality-guard retry around Pocket output.
window.generateChunk = async function(text, voice, ctx = null) {
  if (!text || text.trim() === '') return null;
  window._lastPocketQualityFailure = null;
  _cancelWorkerIdleRelease();
  const engine = _resolveActiveEngine();
  if (!_isNeuralEngine(engine)) return null;

  const ready = await _loadPocketEngine();
  if (!ready || ttsWorkers.length === 0) {
    console.warn('Neural engine unavailable - skipping generation.');
    return null;
  }

  // Refresh worker session periodically to clear ONNX Runtime internal state
  // accumulation and prevent voice hallucinations. The recycle does a FULL
  // engine reload, so its cost is backend-dependent, and so is the threshold:
  //  - WASM (incl. iOS): the reload re-inits sessions from cached model bytes
  //    (cheap), and this is where the reported long-form degradation onset
  //    (~15-20 min of listening, ~paragraph 25-30) appeared — so recycle often
  //    (every 20) to stay ahead of onset.
  //  - WebGPU: the reload re-creates the GPU session and re-fetches the ORT
  //    runtime — expensive and visible ("downloading models again"), and over a
  //    long story the reload churn dominates caching time. Recycle far less
  //    often (every 60); the WebGPU EP doesn't show the same WASM-state drift.
  await _maybeRecyclePocketEngine();

  window._pocketActiveSynthesis = (window._pocketActiveSynthesis || 0) + 1;
  const canResetSharedEngine = () => (window._pocketActiveSynthesis || 0) <= 1;
  window.setExperienceSuppressed?.(true, 'pocket-synthesis');
  window.setCinematicSynthesisSuppressed?.(true);
  try {
    const _t0 = performance.now();
    const route = _resolvePocketRoute(engine, voice, text, ctx);
    const first = await _generatePocketAttempt(null, text, route, 0);
    let accepted = first;
    let retryUsed = false;
    let keptBestEffort = false;

    // Background caching skips the full re-render retry: a second pass doubles
    // wall time on phones. Empty/fatal still fails the paragraph so the loop
    // can resurface the error instead of storing silence.
    const qualityRetryNeeded = shouldRetryPocketQuality(first.quality);
    // Only Pocket can render this paragraph differently a second time.
    //
    // The retry chain re-rolls the noise seed and cools the temperature, and
    // Kokoro reads NEITHER -- their workers take speed, expressive and
    // the pronunciation overrides, all identical across attempts. They are one
    // deterministic forward pass, so a re-render of the same text in the same
    // voice returns the same samples, and a guard verdict about that audio
    // ("repeated speech", "pitch shift", "clipping") is guaranteed to repeat.
    //
    // The cost was not small. Up to POCKET_MAX_QUALITY_RETRIES further renders
    // of byte-identical audio, and the first of them tears down and rebuilds an
    // 86 MB ONNX session first -- about 7 seconds on the iPhone 13 Pro Max whose
    // paragraphs already take 20-100s.
    //
    // A retry still earns its place when the FIRST attempt produced no audio to
    // judge: an error, a timeout, a backend reset mid-render. That is a broken
    // attempt rather than a verdict, and a fresh worker really can fix it.
    const deterministicEngine = _isStyleTts2Engine(route.engine);
    const hadNothingToJudge = Boolean(first.error) || !(first.result?.audio?.length > 0);
    const retryCouldDiffer = !deterministicEngine || hadNothingToJudge;
    if (qualityRetryNeeded && !retryCouldDiffer) {
      _logPocketQuality('INFO', `${_synthEngineLabel()} synth quality guard kept the first render (a retry renders identical audio)`,
        first, { retryUsed: false });
    }
    const allowQualityRetry = qualityRetryNeeded && retryCouldDiffer && canResetSharedEngine();
    if (allowQualityRetry) {
      // Re-render once with clean worker state at lower temperature.
      const throughputRetry = _isPocketThroughputCache();
      _logPocketQuality('WARN', throughputRetry
        ? `${_synthEngineLabel()} synth quality guard retrying failed cache paragraph`
        : `${_synthEngineLabel()} synth quality guard retrying with clean worker session`, first, { retryUsed: false });
      const isTimeoutFailure = (first.quality?.reasons || []).some((r) => /timeout/i.test(String(r || '')));
      if (!throughputRetry || isTimeoutFailure) {
        window._pocketParagraphCount = 0;
        try {
          await _resetPocketEngineForBackend();
          await _loadPocketEngine();
        } catch (_) {}
      }
      // The reload above starts whatever engine is active NOW, which is not
      // necessarily the one the route was built for: the commonest way to reach
      // this retry is the reader switching engines mid-cache, which fails the
      // in-flight paragraph with "Pocket backend reset". Replaying the old route
      // then sent a Kitten voice id to a freshly built Pocket worker, which
      // answered "Unknown built-in voice: expr-voice-3-f" and lost the paragraph.
      //
      // A retry across an engine change is a different request, at a different
      // voice, under a different cache key. Re-resolve it.
      const retryEngine = _resolveActiveEngine();
      const retryRoute = retryEngine === route.engine
        ? route
        : _resolvePocketRoute(retryEngine, _defaultVoiceForEngine(retryEngine), text, ctx);
      if (retryRoute !== route) {
        window.Diagnostics?.log('INFO', 'Quality-guard retry re-routed after an engine change', {
          from: route.engine, to: retryEngine, fromVoice: route.voiceId, toVoice: retryRoute.voiceId,
        });
      }
      // Escalating retries, then best-effort.
      //
      // This used to be a single retry that returned null when it also failed,
      // which DROPPED the paragraph — the reader loses a piece of the story with
      // no indication it happened. That is the worst possible outcome for an
      // audiobook, and it is what forced the detection thresholds to be loosened
      // until they stopped catching real artifacts.
      //
      // Each attempt now re-rolls the latent noise (seedSalt from retryLevel)
      // AND samples cooler (_artifactCappedTemperature steps down per level), so
      // attempts are genuinely independent rather than reproducing the same
      // rejected take. If every attempt still fails we keep the least-bad one
      // instead of dropping content: a slightly artifacted paragraph is
      // recoverable by ear, a missing one is not.
      const attempts = [first];
      for (let level = 1; level <= POCKET_MAX_QUALITY_RETRIES; level++) {
        const attempt = await _generatePocketAttempt(null, text, retryRoute, level);
        attempts.push(attempt);
        retryUsed = true;
        if (!attempt.quality.fatal) break;
        _logPocketQuality('WARN', `${_synthEngineLabel()} synth quality guard attempt ${level + 1} rejected`, attempt, {
          retryUsed: true,
          firstReason: first.quality.reasons.join(', '),
        });
      }
      // ONE drift record per paragraph, not one per attempt. The guard demotes
      // after three failures inside its window, so recording per attempt would
      // let a single stubborn paragraph flatten the whole session's prosody by
      // itself — a retry loop is evidence about one paragraph, not three.
      if (_isProsodyArtifact(first)) _recordProsodyOutcome(false);

      const clean = attempts.find((a) => !a.quality.fatal);
      if (clean) {
        accepted = clean;
      } else {
        const best = _leastBadPocketAttempt(attempts);
        _logPocketQuality('ERROR', `${_synthEngineLabel()} synth quality guard rejected every attempt; keeping the least-bad render`, best, {
          retryUsed: true,
          attempts: attempts.length,
          firstReason: first.quality.reasons.join(', '),
        });
        window._lastPocketQualityFailure = {
          text,
          voice,
          reason: best.quality.reasons.join(', '),
          attempts: attempts.length,
          keptBestEffort: true,
        };
        // Only a render with no audio at all is unusable. Anything else is
        // played: the story stays complete.
        if (!best.result?.audio?.length) return null;
        accepted = best;
        keptBestEffort = true;
      }
    } else if (first.quality.fatal) {
      const reason = _isPocketThroughputCache()
        ? 'no retry in throughput mode'
        : 'shared engine is serving another synthesis';
      _logPocketQuality('ERROR', `${_synthEngineLabel()} synth quality guard rejected paragraph (${reason})`, first, { retryUsed: false });
      if (_isProsodyArtifact(first)) _recordProsodyOutcome(false);
      window._lastPocketQualityFailure = {
        text,
        voice,
        reason: first.quality.reasons.join(', '),
      };
      return null;
    } else if (!first.quality.ok) {
      _logPocketQuality('WARN', `${_synthEngineLabel()} synth accepted with a soft quality warning`, first, { retryUsed: false });
    } else {
      _recordProsodyOutcome(true);
    }

    const _ms = Math.round(performance.now() - _t0);
    const synthTelemetry = {
      ms: _ms,
      chars: (text || '').length,
      voice: accepted.route.voiceId,
      emotion: accepted.route.emotion,
      temperature: accepted.opts?.temperature,
      retryUsed,
      throughputMode: _isPocketThroughputCache(),
      engine: _resolveActiveEngine(),
      cacheVersion: POCKET_NARRATION_CACHE_VERSION,
      artifactGuardVersion: POCKET_ARTIFACT_GUARD_VERSION,
      pauseProfileVersion: POCKET_PAUSE_PROFILE_VERSION,
      paragraphPauseSec: POCKET_PARAGRAPH_PAUSE_SEC,
      performancePolicyVersion: POCKET_PERFORMANCE_POLICY_VERSION,
      qualityReason: (accepted.quality.reasons || []).join(', '),
      ...(accepted.result?.telemetry || {}),
      ...(accepted.quality.stats || {}),
    };
    window._lastPocketSynthTelemetry = synthTelemetry;
    _recordPocketTtsCalibrationFromTelemetry(synthTelemetry);
    if (window.Diagnostics) {
      window.Diagnostics.log(_ms > 8000 ? 'WARN' : 'INFO',
        `${_synthEngineLabel()} synth ${_ms}ms${retryUsed ? ' (quality retry)' : ''}${synthTelemetry.throughputMode ? ' (cache throughput)' : ''}`,
        synthTelemetry);
    }

    if (!accepted.result || !accepted.result.audio || accepted.result.audio.length === 0) return null;
    const wavStartedAt = performance.now();
    const wav = _encodeWAV(accepted.result.audio, accepted.result.sampleRate || 24000, {
      fadeInSec: _onsetFadeSecFor(route.voiceId),
    });
    window.Diagnostics?.log('INFO', `${_synthEngineLabel()} WAV encoded`, { wavEncodingMs: Math.round(performance.now() - wavStartedAt), bytes: wav.size });
    // A render we only kept because every attempt failed is good enough to PLAY
    // — the story stays complete — but it must not be written to the cache, or
    // the defect becomes permanent for that paragraph and the reader hears it
    // on every future listen. Leaving it uncached costs one re-render next time
    // and gives the paragraph fresh noise to succeed with. saveAudioChunk
    // enforces this centrally so a new cache-writing call site cannot miss it.
    if (keptBestEffort) wav.pocketBestEffort = true;
    return wav;
  } catch (e) {
    // Pass a yield through untouched: no engine reset (nothing is wrong with
    // the engine), no null (the caller would read that as a failed paragraph).
    if (_isNarrationYield(e)) throw e;
    console.error('Pocket worker inference failed:', e);
    if (canResetSharedEngine()) {
      try { await _resetPocketEngineForBackend(); } catch (_) {}
    }
    return null;
  } finally {
    window._pocketActiveSynthesis = Math.max(0, (window._pocketActiveSynthesis || 1) - 1);
    if (!window._pocketActiveSynthesis) {
      window.setExperienceSuppressed?.(false);
      window.setCinematicSynthesisSuppressed?.(false);
    }
  }
};

window.generateChunkStream = async function(text, voice, onSegment, ctx = null) {
  if (!text || text.trim() === '' || typeof onSegment !== 'function') return null;
  _cancelWorkerIdleRelease();
  const engine = _resolveActiveEngine();
  if (!_isNeuralEngine(engine)) return null;
  const ready = await _loadPocketEngine();
  if (!ready || ttsWorkers.length === 0) return null;

  window._pocketActiveSynthesis = (window._pocketActiveSynthesis || 0) + 1;
  window.setExperienceSuppressed?.(true, 'pocket-synthesis');
  window.setCinematicSynthesisSuppressed?.(true);
  try {
    const startedAt = performance.now();
    const route = _resolvePocketRoute(engine, voice, text, ctx);
    const attempt = await _generatePocketAttempt(null, text, route, 0, { onSegment });
    if (attempt.quality.fatal || !attempt.result?.audio?.length) {
      _logPocketQuality('ERROR', 'Pocket streamed synthesis failed quality validation', attempt, { streamed: true });
      return null;
    }
    const streamTelemetry = {
      ms: Math.round(performance.now() - startedAt),
      voice: route.voiceId,
      emotion: route.emotion,
      streamed: true,
      ...(attempt.result.telemetry || {}),
      ...(attempt.quality.stats || {}),
    };
    window._lastPocketSynthTelemetry = streamTelemetry;
    _recordPocketTtsCalibrationFromTelemetry(streamTelemetry);
    window.Diagnostics?.log('INFO', 'Pocket streamed synthesis complete', streamTelemetry);
    const wavStartedAt = performance.now();
    const wav = _encodeWAV(attempt.result.audio, attempt.result.sampleRate || 24000, {
      fadeInSec: _onsetFadeSecFor(route.voiceId),
    });
    window.Diagnostics?.log('INFO', 'Pocket streamed WAV encoded', { wavEncodingMs: Math.round(performance.now() - wavStartedAt), bytes: wav.size });
    return wav;
  } catch (error) {
    console.error('Pocket streamed inference failed:', error);
    return null;
  } finally {
    window._pocketActiveSynthesis = Math.max(0, (window._pocketActiveSynthesis || 1) - 1);
    if (!window._pocketActiveSynthesis) {
      window.setExperienceSuppressed?.(false);
      window.setCinematicSynthesisSuppressed?.(false);
    }
  }
};

// First-play cold-start cue (Issue 15). On mobile the neural engine warmup is
// deliberately skipped at boot (battery/data), so the very first Play tap must
// load the engine before any audio — a multi-second wait that's easy to mistake
// for a frozen app. The play button already flips to a loading label and the
// reader buffer line shows model-download progress; this adds a one-time,
// accurate heads-up at the moment of the tap so the delay reads as expected.
function _signalColdStartOnce() {
  try {
    const engine = _resolveActiveEngine();
    const ready = typeof window._neuralState === 'function' && window._neuralState() === 'ready';
    if (!_isNeuralEngine(engine) || ready) return;
    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')
      || (navigator.maxTouchPoints || 0) > 0;
    if (!isMobile) return;
    if (localStorage.getItem('pr_coldstart_notice_shown') === 'true') return;
    localStorage.setItem('pr_coldstart_notice_shown', 'true');
    ui.say("Warming up the narrator — the first play takes a few seconds while I load the voice. It's quick after that!", 6000);
  } catch (_) {}
}

export function togglePlayState() {
  const autoStart = _autoStartWhenReady;
  _autoStartWhenReady = false;
  if (!window.currentStory || !window.currentStory.chapters) {
    ui.notify('No story loaded yet — open one from your library first.', 4000);
    return;
  }

  if (!window.isPlaying && _isNeuralEngine(_resolveActiveEngine())
      && window.deferForDeviceSetup?.(() => togglePlayState())) return;

  // No lock while a story is being saved for offline listening: the worker
  // queue puts playback first and preempts the cache render (pocket_worker
  // enqueueGeneration), so blocking the listener here only added a stall.

  let resumePausedPocketAudio = false;
  if (!window.isPlaying && _isNeuralEngine(_resolveActiveEngine())) {
    // Run synchronously in the tap before any model/network await. If isolation
    // requires a navigation, the resume path asks for one fresh tap afterward.
    preparePocketMobileMediaSession();
    if (window.requestPocketNarrationIsolation?.('playback', 'Normal')) return;
    resumePausedPocketAudio = _canResumePausedPocketAudio();
    // The starting runway gate, after the isolation reload so preparation runs
    // in the fast session. It replaced a cache-job gate that counted paragraphs
    // from the START of the story, not from where the reader is. Resuming a
    // paused clip is exempt (it is mid-paragraph), and a voice switch asks for
    // one bypass so the new voice takes over at once.
    const bypass = window.__narrationRunwayBypassOnce === true;
    window.__narrationRunwayBypassOnce = false;
    if (!resumePausedPocketAudio && !bypass && !isNarrationRunwayReady()) {
      const preparing = prepareNarrationRunway();
      ui.playstate(false);
      _lockNote('gateHeld');
      if (autoStart) {
        // The media element was unlocked synchronously above, inside the
        // press, so starting it once the paragraphs are ready is permitted.
        Promise.resolve(preparing).then((runway) => {
          if (runway?.ok && !window.isPlaying && window.currentStory && isNarrationRunwayReady()) {
            _lockNote('autoStarted');
            togglePlayState();
          }
        }).catch(() => {});
      }
      return;
    }
  }

  window.isPlaying = !window.isPlaying;

  if (window.isPlaying) {
    _updatePlayButton(true);
    if (typeof window._setControlsLocked === 'function') window._setControlsLocked(true);
    startBgKeepAlive();
    _signalColdStartOnce();
    if (!resumePausedPocketAudio) playCurrentParagraph();
    else _resumePausedPocketAudio();
  } else {
    _updatePlayButton(false);
    if (typeof window._setControlsLocked === 'function') window._setControlsLocked(false);
    pausePlayback();
  }
}
window.togglePlayState = togglePlayState;

export async function playCurrentParagraph() {
  if (!window.isPlaying) return;
  _playInFlight += 1;
  _playInFlightSince = Date.now();
  try {
    await _playCurrentParagraphNow();
  } finally {
    _playInFlight = Math.max(0, _playInFlight - 1);
  }
}
window.playCurrentParagraph = playCurrentParagraph;

// Runs synchronously up to the first await, exactly as before: at a paragraph
// boundary with the next clip staged, play() is still called inside the
// `ended` event.
async function _playCurrentParagraphNow() {
  const story = window.currentStory;
  if (!story || !story.chapters) {
    pausePlayback();
    return;
  }
  if (typeof window._updateMediaSessionMetadata === 'function') window._updateMediaSessionMetadata();

  const chap = story.chapters[window.currentChapterIndex];
  if (!chap || !chap.paragraphs) {
    pausePlayback();
    return;
  }

  let text = chap.paragraphs[window.currentParagraphIndex];

  while ((!text || text.trim() === '' || _isMetaParagraph(text)) && window.isPlaying) {
    const canAdvance = _advanceIndices();
    if (!canAdvance) {
      _finishStory();
      return;
    }
    text = story.chapters[window.currentChapterIndex].paragraphs[window.currentParagraphIndex];
  }

  if (!window.isPlaying) return;
  ui.paragraph();
  _syncProsodyDriftToPosition();

  const engine = _resolveActiveEngine();
  const voice = _effectiveVoiceForEngine(engine);

  try {
    // THE playback dispatch. Testing for the literal 'pocket' sent every Kokoro
    // paragraph down the Web Speech branch — the engine was loaded and the OS
    // voice spoke instead, which is what "Kokoro is using device voices" was.
    if (_isNeuralEngine(engine)) {
      await _playGeneratedAudio(text, story.title, window.currentChapterIndex, window.currentParagraphIndex, voice);
    } else {
      await _playWebSpeech(text);
    }
  } catch (e) {
    console.error('Playback error:', e);
    pausePlayback();
  }
}

// Kokoro on a desktop. recommendedWasmThreadCount answers 2 for every desktop,
// which suits Pocket (its WebGPU backend does the heavy part, and its WASM
// thread count is then calibrated). Kokoro is WASM only and never calibrated,
// so on a 16-core desktop it rendered on two threads at about the speed of
// speech: the render-ahead could not get ahead. Four threads on a machine with
// eight or more logical cores; phones, tablets and small machines are unchanged.
function _styleTts2ThreadCount(recommended, settings = {}) {
  const base = Math.max(1, Number(recommended) || 1);
  if (window.crossOriginIsolated !== true || settings.lowMemoryMode === true) return base;
  if (isMobileLikePlatform(navigator.userAgent || '') || (navigator.maxTouchPoints || 0) > 1) return base;
  return Number(navigator.hardwareConcurrency || 0) >= 8 ? Math.max(base, 4) : base;
}

let _premiumAudio = window.__pocketMobileMediaElement || null;
let _audioCtx = window.__pocketMobileAudioContext || null;
let _pocketWorkletModulePromise = null;
let _activePocketStream = null;

// Suspend the AudioContext once nothing is streaming through it. This is a
// desktop-only concern by construction: _preferDirectMobileMediaPlayback()
// routes every phone and tablet to a bare HTMLAudioElement (iOS suspends a Web
// Audio graph on screen lock), so _audioCtx is never created there. On desktop
// a running context keeps the audio thread alive through every pause, which is
// real idle power for no benefit. The context object is retained rather than
// closed — _createPocketPcmStream and the keep-alive path both resume it, and
// a closed context cannot be revived.
function _suspendIdleAudioContext() {
  if (!_audioCtx || _activePocketStream || window.isPlaying) return;
  if (_audioCtx.state !== 'running') return;
  Promise.resolve(_audioCtx.suspend()).catch(() => {});
}

async function _createPocketPcmStream(onEnded) {
  if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (!_audioCtx.audioWorklet) throw new Error('AudioWorklet is unavailable.');
  if (!_pocketWorkletModulePromise) {
    _pocketWorkletModulePromise = _audioCtx.audioWorklet.addModule('assets/js/pocket_pcm_worklet.js?v=pcm-v2');
  }
  await _pocketWorkletModulePromise;
  if (_audioCtx.state === 'suspended') await _audioCtx.resume();

  const node = new AudioWorkletNode(_audioCtx, 'pocket-pcm-stream', { outputChannelCount: [2] });
  const stream = {
    node,
    segments: 0,
    bufferedSamples: 0,
    sourceSampleRate: 24000,
    connected: false,
    stopped: false,
    start() {
      if (this.stopped || this.connected) return false;
      node.connect(_audioCtx.destination);
      this.connected = true;
      return true;
    },
    enqueue(data) {
      if (this.stopped || !data?.audio?.length) return false;
      if (this.segments === 0) {
        this.sourceSampleRate = data.sampleRate || 24000;
        node.port.postMessage({
          type: 'configure',
          sampleRate: this.sourceSampleRate,
          playbackRate: getEffectivePlaybackRate(),
        });
      }
      this.segments += 1;
      this.bufferedSamples += data.audio.length;
      node.port.postMessage({ type: 'segment', audio: data.audio }, [data.audio.buffer]);
      return this.bufferedSamples / this.sourceSampleRate >= 1.0 ? this.start() : false;
    },
    end() {
      if (this.stopped) return;
      this.start();
      node.port.postMessage({ type: 'end' });
    },
    stop() {
      if (this.stopped) return;
      this.stopped = true;
      node.port.postMessage({ type: 'stop' });
      if (this.connected) try { node.disconnect(); } catch (_) {}
    },
  };
  node.port.onmessage = (event) => {
    if (event.data?.type !== 'drained' || stream.stopped) return;
    stream.stopped = true;
    if (stream.connected) try { node.disconnect(); } catch (_) {}
    if (_activePocketStream === stream) _activePocketStream = null;
    onEnded?.();
  };
  _activePocketStream?.stop?.();
  _activePocketStream = stream;
  return stream;
}

function _preferDirectMobileMediaPlayback() {
  // Gates the AudioWorklet streaming path only. Desktop can stream PCM through
  // an AudioContext to cut first-audio latency; mobile must not, because iOS
  // suspends an AudioContext on screen lock while a bare media element keeps
  // playing under OS control. Returning true means "play whole paragraphs from
  // the media element", which is also the fallback whenever streaming fails.
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
    || (navigator.maxTouchPoints || 0) > 1;
}

// The narration media element is no longer routed through an AudioContext on
// any platform. That graph existed to host the emotion-boundary gain ramp and
// to duplicate channel 0 across L/R, but the ramp now lives in the encoded
// samples and the encoder emits mono (numChannels = 1), which browsers already
// play to both outputs. Removing it means desktop and mobile share one playback
// path, so what is exercised on desktop is what ships to phones -- and nothing
// holds a MediaElementSource that iOS would suspend on screen lock.
//
// _audioCtx itself is retained: the desktop AudioWorklet streaming path
// (_startPocketStream) still needs it.

// ── Emotion-boundary onset fade ──────────────────────────────────────────────
// When consecutive paragraphs use different voice conditioning (emotion
// switch), the timbre steps at the chunk boundary. A short onset ramp on the
// incoming chunk softens it so residual differences the anchored pack doesn't
// remove read as delivery, not a speaker change.
//
// The ramp is now baked into the samples at encode time (see _encodeWAV) rather
// than applied by a Web Audio gain node, because the gain path was unreachable
// on every phone. Tracking therefore moves from "last played" to "last
// synthesized": paragraphs are synthesized in reading order by the live player,
// the lookahead and the background cacher alike, so the preceding synthesis is
// the preceding paragraph.
//
// TRADEOFF: the ramp is part of the cached bytes, so a paragraph is no longer a
// pure function of (text, voice) -- one cached during a switch keeps its ramp if
// later replayed after the same emotion. That is inaudible in practice, since
// every paragraph already starts from silence after a paragraph pause, and it
// buys a fade that actually works on the platform most users are on.
let _lastSynthesizedVoiceAsset = null;
const EMOTION_FADE_SEC = 0.18;

function _onsetFadeSecFor(voiceAsset) {
  const switched = _lastSynthesizedVoiceAsset !== null && voiceAsset !== _lastSynthesizedVoiceAsset;
  _lastSynthesizedVoiceAsset = voiceAsset;
  return switched ? EMOTION_FADE_SEC : 0;
}


// ── Playback lookahead prefetch ──────────────────────────────────────────────
// Keep a small runway of upcoming paragraphs synthesized ahead of the playback
// cursor so a screen lock — which suspends the TTS worker on iOS — never lands
// on an uncached paragraph and silently stalls narration. This runs only on
// idle worker time while a paragraph is already playing, always yields to live
// synthesis (which owns the worker), and no-ops when a full background cache
// job is already filling ahead. It renders with the same audio-affecting
// opts live playback uses, so a prefetched paragraph is an instant cache hit
// when the cursor reaches it — no CPU needed, which is exactly what a locked
// iOS screen denies. Con (as flagged to the user): more eager synthesis =
// more battery while playing uncached stretches.
const POCKET_PLAYBACK_LOOKAHEAD = 8;
// On a phone the listener locks the screen, and what has been rendered by
// then may be all there is until it is unlocked: iOS gives a hidden page very
// little time to compute. Eight paragraphs is a minute or two of audio. So on
// phones the lookahead works to a budget of listening time instead, and keeps
// rendering while the screen is on until that much is ready ahead.
const POCKET_LOCKSAFE_LOOKAHEAD_PARAGRAPHS = 60;
const POCKET_LOCKSAFE_LOOKAHEAD_WORDS = 2300;   // about 15 minutes at 155 wpm

function _lookaheadBudget() {
  return _preferDirectMobileMediaPlayback()
    ? { paragraphs: POCKET_LOCKSAFE_LOOKAHEAD_PARAGRAPHS, words: POCKET_LOCKSAFE_LOOKAHEAD_WORDS }
    : { paragraphs: POCKET_PLAYBACK_LOOKAHEAD, words: Infinity };
}

// What is rendered ahead of the cursor, as of the lookahead's last pass.
let _narrationAhead = { paragraphs: 0, words: 0, target: 0, at: 0 };
window.getNarrationAhead = () => ({ ..._narrationAhead });

function _publishNarrationAhead(paragraphs, words, target) {
  const changed = paragraphs !== _narrationAhead.paragraphs || target !== _narrationAhead.target;
  _narrationAhead = { paragraphs, words, target, at: Date.now() };
  if (changed) ui.bufferChanged('ahead');
}
let _lookaheadRunning = false;
let _lookaheadSatisfiedFor = null;
let _lastAudioClockPumpAt = 0;

export function _onAudioClockPump() {
  if (!window.isPlaying || !_isNeuralEngine(_resolveActiveEngine())) return;
  const now = Date.now();
  if (now - _lastAudioClockPumpAt < 2000) return;
  _lastAudioClockPumpAt = now;
  // Staging the next paragraph was tried once, when this one started. If it
  // had not been rendered yet, nothing tried again, and the boundary fell
  // back to a storage read inside the window a locked phone allows. This
  // runs on the audio clock, which keeps ticking when page timers do not.
  _preloadNextParagraphAudio();
  _ensurePlaybackLookahead();
  _watchForStalledNarration(now);
}

// ── Stall watchdog ──────────────────────────────────────────────────────────
// Recovery used to run only when the page became visible again or the listener
// pressed Play on the lock screen: a hand-over that failed with the phone in a
// pocket stayed failed until someone looked. The silent keep-alive loop plays
// for as long as narration is on, so its clock is the one timer a locked phone
// still honours. If it has ticked through several seconds in which narration
// was neither audible nor being rendered, the current paragraph is started
// again -- from here, without waiting for the screen.
const NARRATION_STALL_MS = 6000;
let _narrationStalledSince = 0;

function _narrationIsMoving() {
  if (window._pocketLiveSynthActive === true) return true;            // rendering the paragraph
  if (_activePocketStream && !_activePocketStream.stopped) return true; // desktop stream
  if (_playInFlight > 0 && Date.now() - _playInFlightSince < PLAY_IN_FLIGHT_STALE_MS) return true;
  const audio = window.currentAudio;
  if (typeof SpeechSynthesisUtterance !== 'undefined' && audio instanceof SpeechSynthesisUtterance) return true;
  return audio instanceof HTMLAudioElement && audio.dataset?.pocketNarration === '1'
    && !audio.paused && !audio.ended;
}

function _watchForStalledNarration(now = Date.now()) {
  if (!window.isPlaying || !window.currentStory || _narrationIsMoving()) {
    _narrationStalledSince = 0;
    return;
  }
  if (!_narrationStalledSince) { _narrationStalledSince = now; return; }
  if (now - _narrationStalledSince < NARRATION_STALL_MS) return;
  _narrationStalledSince = 0;
  _recoverStalledPlayback('audio-clock');
}
window._onAudioClockPump = _onAudioClockPump;

function _peekNextIndices(c, p) {
  const story = window.currentStory;
  if (!story?.chapters?.[c]?.paragraphs) return null;
  if (p + 1 < story.chapters[c].paragraphs.length) return { c, p: p + 1 };
  if (c + 1 < story.chapters.length && story.chapters[c + 1]?.paragraphs?.length) return { c: c + 1, p: 0 };
  return null;
}

// Live playback must always win the single worker; bail the instant it needs it.
function _lookaheadShouldYield() {
  return !window.isPlaying || window._pocketLiveSynthActive === true || window._playPriority === true;
}

async function _ensurePlaybackLookahead() {
  if (_lookaheadRunning) return;
  if (!_isNeuralEngine(_resolveActiveEngine())) return;
  if (window.BufferManager?.isActive) return;   // the full cacher already fills ahead of the cursor
  if (_lookaheadShouldYield()) return;
  const story = window.currentStory;
  if (!story?.chapters) return;
  // A pass that found the whole budget already rendered has nothing to add
  // until the cursor moves; without this the audio clock re-read every slot
  // from storage every two seconds.
  const passKey = `${story.storyKey || story.title}::${window.currentChapterIndex}::${window.currentParagraphIndex}::${_effectiveVoiceForEngine(_resolveActiveEngine())}`;
  if (_lookaheadSatisfiedFor === passKey) return;
  _lookaheadRunning = true;
  let interrupted = false;
  try {
    // Must be the RESOLVED engine, not the literal. Pinned to 'pocket' this
    // rewrote every Kokoro voice into a Pocket emotion asset, read and wrote
    // cache keys under engine 'pocket' with the Pocket prosody tag while
    // playback reads 'kokoro' with an empty tag -- so every slot was a
    // guaranteed miss, and each miss then committed the worker to a synthesis
    // that could not succeed.
    const engine = _resolveActiveEngine();
    const title = story.title;
    const storyRef = story.storyKey || window.getStoryStableKey?.(story) || title;
    const selVoice = _effectiveVoiceForEngine(engine);
    let c = window.currentChapterIndex, p = window.currentParagraphIndex;
    const budget = _lookaheadBudget();
    let aheadParagraphs = 0;
    let aheadWords = 0;
    for (let i = 0; i < budget.paragraphs; i++) {
      if (_lookaheadShouldYield()) { interrupted = true; break; }
      if (aheadWords >= budget.words) break;
      const nxt = _peekNextIndices(c, p);
      if (!nxt) break;              // end of story
      c = nxt.c; p = nxt.p;
      const text = story.chapters[c]?.paragraphs?.[p];
      if (!text || text.trim() === '' || _isMetaParagraph(text)) continue;
      const slotWords = text.split(/\s+/).filter(Boolean).length;
      const cleanVoice = resolveVoiceWithSentiment(engine, selVoice, text, { storyTitle: title, chapIdx: c, paraIdx: p });
      // Already rendered under either render-mode tag? Then this slot is safe.
      let cached = false;
      for (const tag of _prosodyCacheTagVariants(engine)) {
        if (await getAudioChunk(storyRef, c, p, engine, cleanVoice + tag, text)) { cached = true; break; }
      }
      if (cached) {
        aheadParagraphs += 1;
        aheadWords += slotWords;
        _publishNarrationAhead(aheadParagraphs, aheadWords, budget.paragraphs);
        continue;
      }
      if (_lookaheadShouldYield()) { interrupted = true; break; }   // re-check right before committing the worker
      const audioBlob = await window.generateChunk(text, cleanVoice, { storyTitle: title, chapIdx: c, paraIdx: p });
      if (!audioBlob) { interrupted = true; break; }   // could not render it: stop here, the next pass retries
      if (audioBlob) {
        const cacheVoice = cleanVoice + (typeof _prosodyCacheTag === 'function' ? _prosodyCacheTag(engine) : '');
        await saveAudioChunk(storyRef, c, p, engine, cacheVoice, audioBlob, false, text).catch(() => {});
        _lockNote('rendered');
        aheadParagraphs += 1;
        aheadWords += slotWords;
        _publishNarrationAhead(aheadParagraphs, aheadWords, budget.paragraphs);
        // It may be the very next paragraph: stage it now rather than at the boundary.
        _preloadNextParagraphAudio();
        window.Diagnostics?.log?.('INFO', 'Playback lookahead cached paragraph ahead of the cursor', { chapIdx: c, paraIdx: p });
      }
    }
    if (!interrupted) _lookaheadSatisfiedFor = passKey;
  } catch (e) {
    window.Diagnostics?.log?.('WARN', 'Playback lookahead prefetch skipped', { error: e?.message || String(e) });
  } finally {
    _lookaheadRunning = false;
  }
}
window._ensurePlaybackLookahead = _ensurePlaybackLookahead;

// ── Starting runway (Play unlocks at 10 ready paragraphs) ────────────────────
// Owner's requirement (2026-11-26): narration may not start until the
// paragraphs from the reading position on are already rendered -- ten of them,
// or the rest of the story if fewer remain. Starting on one live-rendered
// paragraph meant the listener waited mid-chapter whenever synthesis fell
// behind; a ten-paragraph head start is the runway the lookahead then keeps
// topped up. The model's load progress and this count are what the UI shows
// until then.
//
// Renders here carry playback priority (_playPriority), so they preempt a
// background cache job: that job walks the story from the first paragraph and
// would otherwise reach a reader at chapter 5 last.
export const NARRATION_START_RUNWAY = 10;
let _runwayGen = 0;
let _runway = null; // { key, storyRef, voice, chapter, paragraph, ready, target, preparing, ok, error }

function _runwayContext() {
  const story = window.currentStory;
  const engine = _resolveActiveEngine();
  if (!story?.chapters || !_isNeuralEngine(engine)) return null;
  const title = story.title;
  const storyRef = story.storyKey || window.getStoryStableKey?.(story) || title;
  const voice = _effectiveVoiceForEngine(engine);
  const chapter = Number(window.currentChapterIndex) || 0;
  const paragraph = Number(window.currentParagraphIndex) || 0;
  return { story, engine, title, storyRef, voice, chapter, paragraph, key: `${storyRef}::${engine}::${voice}::${chapter}::${paragraph}` };
}

// The current paragraph and the speakable ones after it, up to `target`.
function _runwaySlots(ctx, target) {
  const slots = [];
  let pos = { c: ctx.chapter, p: ctx.paragraph };
  while (pos && slots.length < target) {
    const text = ctx.story.chapters[pos.c]?.paragraphs?.[pos.p];
    if (text && text.trim() && !_isMetaParagraph(text)) slots.push({ c: pos.c, p: pos.p, text });
    pos = _peekNextIndices(pos.c, pos.p);
  }
  return slots;
}

async function _runwaySlotCached(ctx, slot) {
  const { text } = slot;
  const cleanVoice = resolveVoiceWithSentiment(ctx.engine, ctx.voice, text, { storyTitle: ctx.title, chapIdx: slot.c, paraIdx: slot.p });
  for (const tag of _prosodyCacheTagVariants(ctx.engine)) {
    if (await getAudioChunk(ctx.storyRef, slot.c, slot.p, ctx.engine, cleanVoice + tag, text)) return true;
  }
  return false;
}

function _publishRunway(ctx, fields) {
  _runway = {
    key: ctx?.key || null,
    storyRef: ctx?.storyRef || null,
    voice: ctx?.voice || null,
    chapter: ctx?.chapter ?? 0,
    paragraph: ctx?.paragraph ?? 0,
    ready: 0,
    target: 0,
    preparing: false,
    ok: false,
    error: null,
    ...fields,
  };
  _runway.ok = !_runway.error && _runway.target > 0 && _runway.ready >= _runway.target;
  ui.runway({ ..._runway });
  return _runway;
}

// True when Play may start narration at the current position.
export function isNarrationRunwayReady() {
  const ctx = _runwayContext();
  if (!ctx) return true;               // device voice: nothing to render ahead
  if (_canResumePausedPocketAudio()) return true; // mid-paragraph: resume, not a fresh start
  return !!(_runway && _runway.ok && _runway.key === ctx.key);
}
window.isNarrationRunwayReady = isNarrationRunwayReady;
// `current`: the snapshot is for the reading position as it is now (a seek or
// voice change since leaves it describing somewhere else).
window.getNarrationRunway = () => {
  if (!_runway) return null;
  const ctx = _runwayContext();
  return { ..._runway, current: !!ctx && _runway.key === ctx.key };
};

// Render (or find in the cache) the paragraphs Play needs. Idempotent for the
// same position: a call while one is running for it just returns that run.
let _runwayPromise = null;
let _runwayPromiseKey = null;
export function prepareNarrationRunway({ target = NARRATION_START_RUNWAY } = {}) {
  const ctx = _runwayContext();
  if (!ctx) return Promise.resolve(null);
  const wanted = `${ctx.key}::${target}`;
  if (_runwayPromise && _runwayPromiseKey === wanted) return _runwayPromise;
  const gen = ++_runwayGen;
  _runwayPromiseKey = wanted;
  _runwayPromise = (async () => {
    const slots = _runwaySlots(ctx, Math.max(1, target));
    const need = slots.length;
    let ready = 0;
    const stale = () => gen !== _runwayGen;
    _publishRunway(ctx, { ready, target: need, preparing: need > 0 });
    try {
      for (const slot of slots) {
        if (stale()) return _runway;
        if (!(await _runwaySlotCached(ctx, slot))) {
          if (stale()) return _runway;
          const cleanVoice = resolveVoiceWithSentiment(ctx.engine, ctx.voice, slot.text, { storyTitle: ctx.title, chapIdx: slot.c, paraIdx: slot.p });
          window._playPriority = true;
          let blob = null;
          try {
            if (ctx.engine === 'pocket') await _ensurePocketBackendOptimizedForVoice(cleanVoice);
            blob = await window.generateChunk(slot.text, cleanVoice, { storyTitle: ctx.title, chapIdx: slot.c, paraIdx: slot.p });
          } finally {
            window._playPriority = false;
          }
          if (stale()) return _runway;
          if (!(blob instanceof Blob) || blob.size < 100) {
            return _publishRunway(ctx, { ready, target: need, preparing: false, error: 'The voice could not render this paragraph.' });
          }
          const cacheVoice = cleanVoice + _prosodyCacheTag(ctx.engine);
          await saveAudioChunk(ctx.storyRef, slot.c, slot.p, ctx.engine, cacheVoice, blob, false, slot.text).catch(() => {});
        }
        ready += 1;
        _publishRunway(ctx, { ready, target: need, preparing: ready < need });
      }
      return _publishRunway(ctx, { ready, target: need, preparing: false });
    } catch (error) {
      if (stale()) return _runway;
      window.Diagnostics?.log?.('WARN', 'Starting runway failed', { error: error?.message || String(error) });
      return _publishRunway(ctx, { ready, target: need, preparing: false, error: error?.message || String(error) });
    } finally {
      if (!stale()) { _runwayPromise = null; _runwayPromiseKey = null; }
    }
  })();
  return _runwayPromise;
}
window.prepareNarrationRunway = prepareNarrationRunway;

// A new story, seek or voice makes the old runway irrelevant; its in-flight
// render finishes (it cannot be cancelled) but nothing more is queued for it.
export function cancelNarrationRunway() {
  _runwayGen += 1;
  _runwayPromise = null;
  _runwayPromiseKey = null;
}
window.cancelNarrationRunway = cancelNarrationRunway;

async function _playGeneratedAudio(text, title, chapIdx, paraIdx, voice) {
  const engine = _resolveActiveEngine();
  const storyRef = window.currentStory?.storyKey || window.getStoryStableKey?.(window.currentStory) || title;
  // Pass the chunk position so the deterministic chapter emotion plan is used;
  // the background cacher (buffer_manager.js) passes the same ctx, so both
  // resolve the identical emotion → identical voice asset → identical cache key.
  const cleanVoice = resolveVoiceWithSentiment(engine, voice, text, { storyTitle: title, chapIdx, paraIdx });
  // Look up every remaining tag variant. Cache and live now share one render,
  // so this is usually a single key; variants stay so a deploy that left an
  // older tag in IndexedDB can still hit until narrv rotates it out.
  const cacheVoice = cleanVoice + (typeof _prosodyCacheTag === 'function' ? _prosodyCacheTag(engine) : '');

  const _playT0 = performance.now();
  let _cacheHit = true;

  // A paragraph handed over by the preloader needs no storage round-trip, which
  // is the whole point: with the screen locked, the `ended` window is too short
  // to reliably complete an IndexedDB read before play() must be called.
  let audioBlob = _takePreloadedParagraph(storyRef, chapIdx, paraIdx, cleanVoice);
  const _wasStaged = audioBlob instanceof Blob;
  if (!audioBlob) {
    for (const tag of _prosodyCacheTagVariants(engine)) {
      audioBlob = await getAudioChunk(storyRef, chapIdx, paraIdx, engine, cleanVoice + tag, text);
      if (!audioBlob && storyRef !== title) {
        audioBlob = await getAudioChunk(title, chapIdx, paraIdx, engine, cleanVoice + tag, text);
        if (audioBlob) saveAudioChunk(storyRef, chapIdx, paraIdx, engine, cleanVoice + tag, audioBlob, false, text).catch(() => {});
      }
      if (audioBlob) break;
    }
  }
  if (!(audioBlob instanceof Blob) || audioBlob.size < 100) audioBlob = null;
  let streamedPlayback = false;

  if (!audioBlob) {
    _cacheHit = false;
    window._playPriority = true;
    window._pocketLiveSynthActive = true;

    // Show that it's generating audio, not frozen
    if (typeof _setPlayBtnLoading === 'function') _setPlayBtnLoading(true, '🧠 Synthesizing...');

    let stream = null;
    try {
      if (engine === 'pocket') await _ensurePocketBackendOptimizedForVoice(cleanVoice);
      // Segment streaming is a Pocket capability: it is autoregressive, so it
      // can hand back audio while it is still generating. Kokoro is one forward
      // pass and returns the whole utterance at once, so a stream would collect
      // zero segments and be torn down again -- an AudioWorklet built and
      // discarded on every paragraph for nothing.
      if (engine === 'pocket' && !_preferDirectMobileMediaPlayback()) {
        try {
          stream = await _createPocketPcmStream(() => {
            if (window.isPlaying) _handleParagraphEnd();
          });
        } catch (streamError) {
          window.Diagnostics?.log('WARN', 'Pocket streaming unavailable; using full-paragraph playback', { error: streamError?.message || String(streamError) });
        }
      }
      audioBlob = stream
        ? await window.generateChunkStream(text, cleanVoice, (segment) => {
            const playbackStarted = stream.enqueue(segment);
            if (!streamedPlayback && playbackStarted) {
              streamedPlayback = true;
              if (typeof _setPlayBtnLoading === 'function') _setPlayBtnLoading(false);
              window.Diagnostics?.log('INFO', 'Pocket first streamed audio available', { firstSegmentMs: segment.firstSegmentMs });
            }
          }, { storyTitle: title, chapIdx, paraIdx })
        : await window.generateChunk(text, cleanVoice, { storyTitle: title, chapIdx, paraIdx });
      if (stream) {
        if (audioBlob && stream.segments > 0) {
          stream.end();
          streamedPlayback = true;
          if (typeof _setPlayBtnLoading === 'function') _setPlayBtnLoading(false);
        } else {
          // The streamed render was rejected (quality guard) or failed after
          // audio had already begun. Stopping the stream used to be the end of
          // it: `streamedPlayback` stayed true, so nothing was played, nothing
          // ended, and the player sat on this paragraph showing "playing" in
          // silence until Play was toggled twice. Stop it, forget it, and fall
          // through to a whole-paragraph render, which has the retry chain the
          // streamed path lacks.
          stream.stop();
          if (_activePocketStream === stream) _activePocketStream = null;
          streamedPlayback = false;
          if (!audioBlob && window.isPlaying) {
            window.Diagnostics?.log('WARN', 'Streamed paragraph was rejected; rendering it whole instead', { chapIdx, paraIdx });
            audioBlob = await window.generateChunk(text, cleanVoice, { storyTitle: title, chapIdx, paraIdx });
          }
        }
      }
    } finally {
      window._playPriority = false;
      window._pocketLiveSynthActive = false;
      if (typeof _setPlayBtnLoading === 'function') _setPlayBtnLoading(false);
    }
    if (window.isPlaying) { _updatePlayButton(true); }

    if (!window.isPlaying) {
      console.log('User paused during generation — skipping play.');
      return;
    }

    if (audioBlob) {
      const writeStartedAt = performance.now();
      saveAudioChunk(storyRef, chapIdx, paraIdx, engine, cacheVoice, audioBlob, false, text)
        .then(() => window.Diagnostics?.log('INFO', 'Pocket playback cache write', {
          indexedDbWriteMs: Math.round(performance.now() - writeStartedAt),
          bytes: audioBlob.size,
        }))
        .catch(console.error);
    }
    if (streamedPlayback) {
      _lockNote('played');
      _lockNote('synthesized');
      // Streamed paragraph is playing and the worker is now idle — build the
      // lookahead runway (fire-and-forget; yields at once if not safe).
      if (window.isPlaying) _ensurePlaybackLookahead();
      return;
    }
  }

  if (!audioBlob || !(audioBlob instanceof Blob) || audioBlob.size < 100) {
    // The engine failed to LOAD rather than failing to render this paragraph:
    // _fallbackToWebSpeech has already announced the device voice, so actually
    // use it. Stopping here was the difference between narration that continues
    // less well and total silence one paragraph into the story.
    if (window._pocketNeuralEngineUnavailable === true && window.isPlaying) {
      await _playWebSpeech(text);
      return;
    }
    console.warn('No audio blob for this paragraph — stopping playback to avoid skip-loop.');
    pausePlayback();
    ui.say('The neural engine couldn\'t produce audio. Try switching to Device voice in settings.', 6000);
    return;
  }

  if (!window.currentAudio || !(window.currentAudio instanceof HTMLAudioElement)) {
    if (!_premiumAudio) {
      _premiumAudio = new Audio();
      // Direct HTMLAudioElement output on every platform: iOS suspends a Web
      // Audio graph after the screen locks even while a bare media element
      // stays eligible for OS-controlled playback.
      _bindMediaElementSession(_premiumAudio);
    }
    window.currentAudio = _premiumAudio;
  } else {
    window.currentAudio.pause();
    if (window.currentAudio.src.startsWith('blob:')) {
      URL.revokeObjectURL(window.currentAudio.src);
    }
  }

  const audioUrl = URL.createObjectURL(audioBlob);
  window.currentAudio.src = audioUrl;
  window.currentAudio.loop = false;
  window.currentAudio.volume = 1;
  if (window.currentAudio.dataset) delete window.currentAudio.dataset.pocketUnlock;
  if (window.currentAudio.dataset) {
    window.currentAudio.dataset.pocketNarration = '1';
    window.currentAudio.dataset.pocketStoryRef = String(storyRef);
    window.currentAudio.dataset.pocketChapter = String(chapIdx);
    window.currentAudio.dataset.pocketParagraph = String(paraIdx);
  }
  window.currentAudio.playbackRate = getEffectivePlaybackRate();
  window.currentAudio.load();

  window.currentAudio.onended = () => {
    if (window.currentAudio && window.currentAudio.error) {
      console.warn('Audio element ended with error:', window.currentAudio.error);
      URL.revokeObjectURL(audioUrl);
      pausePlayback();
      return;
    }
    URL.revokeObjectURL(audioUrl);
    if (window.isPlaying) _handleParagraphEnd();
  };

  window.currentAudio.onerror = (e) => {
    console.error('Audio playback error:', e);
    URL.revokeObjectURL(audioUrl);
    pausePlayback();
    ui.companion('virtue_annoyed_bubble');
  };



  try {
    // Only the desktop AudioWorklet streaming path owns an AudioContext now, and
    // this element does not route through it. Resume it anyway when one exists
    // and the browser suspended it, so a backgrounded tab does not strand a
    // streamed segment. resume() on a running context is a harmless no-op, and
    // on mobile there is no context to resume.
    if (_audioCtx && _audioCtx.state === 'suspended') {
      try { await _audioCtx.resume(); } catch (e) {}
    }
    await window.currentAudio.play();
    _lockNote('played');
    _lockNote(_wasStaged ? 'staged' : _cacheHit ? 'fromStorage' : 'synthesized');
    // Resolve the next paragraph now, while this one is playing and the tab
    // still has normal execution. At the boundary it is handed over
    // synchronously, so a locked screen never has to complete a storage read
    // inside the brief post-`ended` window.
    _preloadNextParagraphAudio();
    // Play-start latency telemetry — flags the "stuck play button" class of
    // issues (cache miss forcing an on-the-fly synth) in diagnostic files.
    if (window.Diagnostics) {
      const _ms = Math.round(performance.now() - _playT0);
      window.Diagnostics.log(_ms > 3000 ? 'WARN' : 'INFO',
                             `Play start ${_ms}ms (${_cacheHit ? 'cache hit' : 'synthesized'})`,
                             { ms: _ms, cacheHit: _cacheHit });
    }
    // This paragraph is now playing on the audio element and the worker is
    // idle — synthesize the next few ahead so a screen lock can't strand us on
    // an uncached paragraph. Fire-and-forget; it yields at once if not safe.
    if (window.isPlaying) _ensurePlaybackLookahead();
  } catch (playError) {
    console.warn('Autoplay blocked:', playError);
    _lockNote('playRefused');
    pausePlayback();
    ui.say('Tap Play to begin - your browser needs a user gesture first.', 5000);
  }
}

async function _playWebSpeech(text) {
  if (!('speechSynthesis' in window)) {
    ui.notify('This browser has no built-in speech engine. Switch to a Pocket voice in Settings.', 6000);
    pausePlayback();
    return;
  }

  // Resume if already paused
  if (window.speechSynthesis.paused && window.currentAudio instanceof SpeechSynthesisUtterance) {
    window.speechSynthesis.resume();
    return;
  }

  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = getEffectivePlaybackRate();
  const voices = window.speechSynthesis.getVoices();
  const preferredName = _savedVoiceForEngine('webspeech');
  let picked = voices.find(v => v.name === preferredName) || voices.find(v => v.lang.startsWith('en'));

  if (picked) utterance.voice = picked;

  utterance.onend = () => {
    if (window.isPlaying) _handleParagraphEnd();
  };

  utterance.onerror = (e) => {
    if (e.error !== 'canceled' && window.isPlaying) {
      window.pausePlayback();
      ui.say('Speech synthesis failed. Playback paused.', 5000);
    }
  };

  window.currentAudio = utterance;
  window.speechSynthesis.speak(utterance);
}

export function pausePlayback() {
  window.isPlaying = false;
  _updatePlayButton(false);
  if (typeof window._setControlsLocked === 'function') window._setControlsLocked(false);
  stopBgKeepAlive(); // stop keep-alive when not actively playing
  _activePocketStream?.stop?.();
  _activePocketStream = null;
  _suspendIdleAudioContext();

  if (window.currentAudio instanceof HTMLAudioElement) {
    window.currentAudio.pause();
  } else if ('speechSynthesis' in window && window.currentAudio instanceof SpeechSynthesisUtterance) {
    window.speechSynthesis.pause();
  }
  // Reclaim the resident TTS models if the user stays paused (skipped while a
  // background cache job is running — that path manages its own workers).
  _scheduleWorkerIdleRelease();
}
window.pausePlayback = pausePlayback;

function _canResumePausedPocketAudio() {
  const audio = window.currentAudio;
  if (!(audio instanceof HTMLAudioElement) || !audio.paused || audio.ended) return false;
  if (audio.dataset?.pocketNarration !== '1' || !audio.src) return false;
  const story = window.currentStory;
  const storyRef = story?.storyKey || window.getStoryStableKey?.(story) || story?.title;
  return audio.dataset.pocketStoryRef === String(storyRef)
    && Number(audio.dataset.pocketChapter) === Number(window.currentChapterIndex)
    && Number(audio.dataset.pocketParagraph) === Number(window.currentParagraphIndex);
}

async function _resumePausedPocketAudio() {
  try {
    await window.currentAudio.play();
    _updatePlayButton(true);
  } catch (error) {
    console.warn('Could not resume paused narration; reloading the paragraph.', error);
    _releaseCurrentAudio();
    if (window.isPlaying) playCurrentParagraph();
  }
}

// Drop our reference to the current audio, first revoking the reusable element's
// blob URL if it has one. Manual skip/seek pauses the element and reloads a new
// source, so the normal end-of-paragraph revoke (in onended) never fires for the
// old clip — without this each jump leaks one ObjectURL. Also nulls WebSpeech
// utterances so _playWebSpeech speaks the new text instead of resuming the old.
function _releaseCurrentAudio() {
  // Any manual jump invalidates the preloaded next paragraph. The key check in
  // _takePreloadedParagraph would already refuse a stale entry, so this is about
  // not holding a decoded blob for audio the reader has skipped past.
  _discardParagraphPreload();
  _activePocketStream?.stop?.();
  _activePocketStream = null;
  const a = window.currentAudio;
  if (a instanceof HTMLAudioElement && typeof a.src === 'string' && a.src.startsWith('blob:')) {
    try { URL.revokeObjectURL(a.src); } catch (e) {}
  }
  if (a instanceof HTMLAudioElement && a.dataset) {
    delete a.dataset.pocketNarration;
    delete a.dataset.pocketStoryRef;
    delete a.dataset.pocketChapter;
    delete a.dataset.pocketParagraph;
  }
  window.currentAudio = null;
}
// A voice change: the loaded clip and the staged next paragraph are in the old
// voice. Without this, Play resumed the old clip mid-paragraph and the next
// paragraph waited on the re-cache, so the switch only landed a paragraph or
// more later.
window._releaseCurrentNarrationAudio = _releaseCurrentAudio;

// recordDailyActivity now lives in library_manager.js (an eagerly-loaded
// module) so daily-streak tracking fires on every app open, not only sessions
// where the user triggers this lazily-loaded narration module. Still called
// from _handleParagraphEnd below — by the time that runs, narration is active
// and library_manager.js (eager) has long since defined the global.

function _checkpointPlaybackProgress() {
  const story = window.currentStory;
  // Resolve by stable ref first (storyKey), so two library entries sharing a
  // title can't send this story's progress to the wrong one; fall back to the
  // legacy unique-title match when there's no ref/library helper.
  const storyRef = story?.storyKey || window.getStoryStableKey?.(story) || story?.title;
  const libraryStory = window.findLibraryStoryByRef?.(storyRef)
    || window.userProfile?.library?.find((item) => item.title === story?.title);
  if (!libraryStory) return;
  libraryStory.progressChapter = window.currentChapterIndex;
  libraryStory.progressParagraph = window.currentParagraphIndex;
  libraryStory.lastRead = Date.now();
  window.stampStorySyncField?.(libraryStory, 'progress');
  window.recordStoryHistory?.(libraryStory, { silent: true });
  window.saveLocalData?.();
}

// ── Next-paragraph preload (locked-screen playback continuity) ───────────────
// With the screen off, the only JS a backgrounded tab reliably gets is the
// short window after a media event. Resolving the next paragraph inside that
// window means an IndexedDB open + read + blob decode before play() can even be
// called, and if the window closes first, narration simply stops — which is why
// playback died after one paragraph once the phone locked.
//
// So the next paragraph is resolved *while the current one is still playing*,
// when there is plenty of time, and handed over synchronously at the boundary.
// Only already-cached audio is preloaded; synthesis stays the lookahead's job.
let _paragraphPreload = null;   // { key, blob }
let _preloadInFlight = false;

const _preloadKey = (storyRef, chapIdx, paraIdx, voice) => `${storyRef}::${chapIdx}::${paraIdx}::${voice}`;

function _takePreloadedParagraph(storyRef, chapIdx, paraIdx, voice) {
  if (!_paragraphPreload) return null;
  if (_paragraphPreload.key !== _preloadKey(storyRef, chapIdx, paraIdx, voice)) return null;
  const blob = _paragraphPreload.blob;
  _paragraphPreload = null;
  return blob instanceof Blob && blob.size >= 100 ? blob : null;
}

function _discardParagraphPreload() {
  _paragraphPreload = null;
}
window._discardParagraphPreload = _discardParagraphPreload;

async function _preloadNextParagraphAudio() {
  if (_preloadInFlight || !window.isPlaying) return;
  const story = window.currentStory;
  if (!story?.chapters) return;
  const next = _peekNextIndices(window.currentChapterIndex, window.currentParagraphIndex);
  if (!next) return;

  const engine = _resolveActiveEngine();
  if (!_isNeuralEngine(engine)) return;
  const text = story.chapters[next.c]?.paragraphs?.[next.p];
  if (!text || !text.trim() || _isMetaParagraph(text)) return;

  const title = story.title;
  const storyRef = story.storyKey || window.getStoryStableKey?.(story) || title;
  const selVoice = _effectiveVoiceForEngine(engine);
  const cleanVoice = resolveVoiceWithSentiment(engine, selVoice, text, {
    storyTitle: title, chapIdx: next.c, paraIdx: next.p,
  });
  const key = _preloadKey(storyRef, next.c, next.p, cleanVoice);
  if (_paragraphPreload?.key === key) return;

  _preloadInFlight = true;
  try {
    for (const tag of _prosodyCacheTagVariants(engine)) {
      const blob = await getAudioChunk(storyRef, next.c, next.p, engine, cleanVoice + tag, text)
        || (storyRef !== title
          ? await getAudioChunk(title, next.c, next.p, engine, cleanVoice + tag, text)
          : null);
      if (blob instanceof Blob && blob.size >= 100) {
        // Indices may have moved while awaiting (a skip, or the paragraph ended
        // early); a stale entry is simply never claimed, and the key check in
        // _takePreloadedParagraph makes that safe rather than wrong.
        _paragraphPreload = { key, blob };
        return;
      }
    }
  } catch (error) {
    window.Diagnostics?.log?.('WARN', 'Next-paragraph preload skipped', { error: error?.message || String(error) });
  } finally {
    _preloadInFlight = false;
  }
}
window._preloadNextParagraphAudio = _preloadNextParagraphAudio;

// Read-only view of the preload slot. Background playback fails silently by
// nature — the phone is in a pocket, nobody is watching a console — so being
// able to ask "is the next paragraph actually staged?" is the difference
// between diagnosing a stall and guessing at it.
window.inspectPocketPreload = () => (_paragraphPreload
  ? { staged: true, key: _paragraphPreload.key, bytes: _paragraphPreload.blob?.size ?? 0 }
  : { staged: false });

function _handleParagraphEnd() {
  // Ordering here is load-bearing for locked-screen playback. This runs inside
  // the `ended` media event, which is the only JS window a backgrounded iOS tab
  // reliably gets — and play() is far more likely to be honoured early in it.
  // Statistics, streak tracking and the achievement sweep used to run FIRST,
  // spending that window on bookkeeping before the next paragraph was even
  // requested. Capture what the stats need, start the audio, then account.
  let pendingWords = 0;
  const chap = window.currentStory?.chapters?.[window.currentChapterIndex];
  if (chap?.paragraphs) {
    const text = chap.paragraphs[window.currentParagraphIndex] || '';
    pendingWords = text.split(/\s+/).filter(Boolean).length;
  }

  const canAdvance = _advanceIndices();
  if (canAdvance) {
    playCurrentParagraph();
  }

  // Everything below is bookkeeping — safe to run after playback is under way.
  if (pendingWords && window.userProfile?.stats) {
    if (typeof window.incrementDeviceStat === 'function') window.incrementDeviceStat('totalWords', pendingWords);
    else {
      window.userProfile.stats.totalWords = (window.userProfile.stats.totalWords || 0) + pendingWords;
      window.userProfile.stats.hoursListened = window.userProfile.stats.totalWords / 9000;
    }
    // Shared daily tracking (streak / distinct days / first day) + the
    // achievement check. Listening counts as activity for the day too.
    if (typeof window.recordDailyActivity === 'function') window.recordDailyActivity();
  }

  _checkpointPlaybackProgress();
  if (!canAdvance) _finishStory();
}

function _advanceIndices() {
  const story = window.currentStory;
  if (!story) return false;
  const c = window.currentChapterIndex;
  const p = window.currentParagraphIndex;

  if (!story.chapters || !story.chapters[c] || !story.chapters[c].paragraphs) return false;

  if (p + 1 < story.chapters[c].paragraphs.length) {
    window.currentParagraphIndex++;
    return true;
  }
  // Walk forward past any chapter with nothing to read. A chapter can legitimately
  // arrive empty -- a source body the parser could not read, a curated .json that
  // never passed through normalizeStoryChapters -- and it is deliberately KEPT in
  // the array so every chapter number after it stays true. Landing on one used to
  // hand playCurrentParagraph an undefined paragraph, which ends narration at the
  // gap instead of reading on.
  for (let next = c + 1; next < story.chapters.length; next++) {
    if (!story.chapters[next]?.paragraphs?.length) continue;
    window.currentChapterIndex = next;
    window.currentParagraphIndex = 0;
    window.incrementDeviceStat?.('chaptersCompleted', 1);
    return true;
  }
  return false;
}

function _finishStory() {
  window.isPlaying = false;
  _updatePlayButton(false);
  if (typeof window._setControlsLocked === 'function') window._setControlsLocked(false);
  _activePocketStream?.stop?.();
  _activePocketStream = null;
  _suspendIdleAudioContext();
  stopBgKeepAlive();
  // The story is over -- there is nothing left to resume, so take the Now
  // Playing entry down rather than leaving a paused one on the lock screen.
  releaseAudioSession();
  _scheduleWorkerIdleRelease();

  if (typeof window.incrementDeviceStat === 'function') window.incrementDeviceStat('finishedStories', 1);
  else if (window.userProfile?.stats) window.userProfile.stats.finishedStories = (window.userProfile.stats.finishedStories || 0) + 1;

  if (window.userProfile?.library) {
    const storyRef = window.currentStory.storyKey || window.getStoryStableKey?.(window.currentStory) || window.currentStory.title;
    const libStory = window.findLibraryStoryByRef?.(storyRef, window.userProfile.library);
    if (libStory) {
      libStory.isFinished = true;
      if (typeof window.stampStorySyncField === 'function') window.stampStorySyncField(libStory, 'progress');
    }
    if (typeof window.saveLocalData === 'function') window.saveLocalData();
  }

  ui.companion('virtue_story_complete');
  ui.say('Story complete! I hope you enjoyed it.', 8000);
}

export function skipParagraph(offset) {
  if (!window.currentStory) return;
  const wasPlaying = window.isPlaying;
  pausePlayback();
  _releaseCurrentAudio(); // revoke old blob + force load of the new paragraph
  const story = window.currentStory;
  let c = window.currentChapterIndex;
  let p = window.currentParagraphIndex;

  if (offset > 0) {
    p += offset;
    while (c < story.chapters.length && story.chapters[c] && story.chapters[c].paragraphs && p >= story.chapters[c].paragraphs.length) {
      p -= story.chapters[c].paragraphs.length;
      c++;
    }
    if (c >= story.chapters.length) {
      c = story.chapters.length - 1;
      p = (story.chapters[c] && story.chapters[c].paragraphs) ? story.chapters[c].paragraphs.length - 1 : 0;
    }
  } else if (offset < 0) {
    p += offset;
    while (p < 0 && c > 0) {
      c--;
      // Guarded like the forward branch above. A chapter without a paragraphs
      // array threw a TypeError here and killed the whole skip -- reachable
      // because curated .json stories are returned verbatim and never pass
      // through normalizeStoryChapters, so their shape is not guaranteed.
      p += story.chapters[c]?.paragraphs?.length || 0;
    }
    if (p < 0) {
      c = 0;
      p = 0;
    }
  }

  window.currentChapterIndex = c;
  window.currentParagraphIndex = p;

  window._readerHasScrolled = false;
  ui.paragraph();
  if (wasPlaying) {
    // pausePlayback() above reported "paused" to the page and the lock screen
    // and stopped the keep-alive loop. Only a cache miss put either back, so a
    // skip made from the lock screen or a headset left the Now Playing card
    // showing Play over audible narration (pressing it did nothing) and left
    // the following gaps without the loop that keeps a locked phone awake.
    window.isPlaying = true;
    _updatePlayButton(true);
    startBgKeepAlive();
    playCurrentParagraph();
  }
}
window.skipParagraph = skipParagraph;

export function skipChapter(offset) {
  if (!window.currentStory) return;
  const wasPlaying = window.isPlaying;
  pausePlayback();
  _releaseCurrentAudio(); // revoke old blob + force load of the new chapter
  const story = window.currentStory;
  let c = window.currentChapterIndex + offset;

  if (c < 0) c = 0;
  if (c >= story.chapters.length) c = story.chapters.length - 1;

  window.currentChapterIndex = c;
  window.currentParagraphIndex = 0;

  window._readerHasScrolled = false;
  ui.paragraph();
  if (wasPlaying) {
    // pausePlayback() above reported "paused" to the page and the lock screen
    // and stopped the keep-alive loop. Only a cache miss put either back, so a
    // skip made from the lock screen or a headset left the Now Playing card
    // showing Play over audible narration (pressing it did nothing) and left
    // the following gaps without the loop that keeps a locked phone awake.
    window.isPlaying = true;
    _updatePlayButton(true);
    startBgKeepAlive();
    playCurrentParagraph();
  }
}
window.skipChapter = skipChapter;

export function seekToParagraph(chapterIndex, paragraphIndex) {
  if (!window.currentStory) return;
  const wasPlaying = window.isPlaying;
  pausePlayback();

  window.currentChapterIndex = chapterIndex;
  window.currentParagraphIndex = paragraphIndex;
  _releaseCurrentAudio(); // revoke old blob + force load new paragraph

  window._readerHasScrolled = false;
  ui.paragraph();

  if (wasPlaying) {
    window.isPlaying = true;
    _updatePlayButton(true);
    startBgKeepAlive();
    playCurrentParagraph();
  }
}
window.seekToParagraph = seekToParagraph;

export function seekToChapter(chapterIndexStr) {
  if (!window.currentStory) return;
  let c = parseInt(chapterIndexStr, 10);
  if (isNaN(c)) return;

  const wasPlaying = window.isPlaying;
  pausePlayback();

  const story = window.currentStory;
  if (c < 0) c = 0;
  if (c >= story.chapters.length) c = story.chapters.length - 1;

  window.currentChapterIndex = c;
  window.currentParagraphIndex = 0;
  _releaseCurrentAudio(); // revoke old blob + force load new chapter

  window._readerHasScrolled = false;
  ui.paragraph();

  if (wasPlaying) {
    window.isPlaying = true;
    _updatePlayButton(true);
    startBgKeepAlive();
    playCurrentParagraph();
  }
}
window.seekToChapter = seekToChapter;

/**
 * The effective playback rate: per-story narration preset first, then the
 * profile setting, then 1.0.
 *
 * There is deliberately NO speed slider or label in the UI. Every playback path
 * used to look up a range input by id and fall back to "1" -- an element that
 * exists nowhere in the app and is created by no module -- so the rate resolved
 * to 1.0 on every paragraph and silently clobbered anything set elsewhere.
 * `settings.speed` and `narrationPreset.speed` were stored, cloud-synced and
 * merged, but never reached playback at all. Speed now comes from the profile,
 * which is the only place it is actually recorded.
 */
export function getEffectivePlaybackRate() {
  const preset = window.currentStory?.narrationPreset || {};
  const raw = Number(preset.speed) || Number(window.userProfile?.settings?.speed) || 1;
  if (!Number.isFinite(raw)) return 1;
  // HTMLAudioElement tolerates a wide range but pitch-corrects poorly outside
  // this band, and the PCM worklet already clamps to the same limits.
  return Math.min(2, Math.max(0.5, raw));
}
window.getEffectivePlaybackRate = getEffectivePlaybackRate;

// A global narration speed lives in settings.speed and is read here on every
// paragraph. Writing it is settings_manager's onNarrationSpeedChange, NOT a
// function in this module: applyPlaybackSpeed() used to live here, exported,
// on window and listed in narration_runtime_loader's deferred actions -- with
// no caller anywhere, because the control it was written for did not exist.
// Reinstating it here would also have meant a slider drag pulling in the whole
// narration runtime through the deferred shim, which is the cost the engine
// select was moved out of this module to avoid.

// Which option the merged control is showing. 'pocket' and 'kokoro' both
// collapse to the neural engine internally, so the raw setting cannot round-trip
// the user's choice on its own.
let _selectedVoiceEngineControlValue = null;

// 'pocket' and 'kokoro' are both the NEURAL path. Every gate below used to test
// for the literal 'pocket', which on a Kokoro device meant generation returned
// null and the caller fell back to the device voice — the engine was selected,
// listed, and never actually asked to speak.
function _isNeuralEngine(engine) {
  // Every gate that guards the narration path reads this; an engine missing
  // from it looks like a device-speech engine to all of them.
  return engine === 'pocket' || engine === 'kokoro';
}

function _defaultVoiceForEngine(engine) {
  if (engine === 'kokoro') {
    const saved = window.userProfile?.settings?.kokoroVoice;
    return isKokoroVoice(saved) ? saved : KOKORO_DEFAULT_VOICE;
  }
  return engine === 'pocket' ? POCKET_DEFAULT_VOICE : '';
}

// Story narration presets store a voice id that used to be ignored at play
// time (only emotion/speed/pronunciations applied). Prefer that id when it
// belongs to the active engine; otherwise fall through to the playbar.
// The reader's saved choice for an engine. Read from settings rather than from
// a <select>: every voice control writes these keys (onVoiceSelectionChange),
// and a core that asks the DOM cannot run under a UI that has no such element.
function _savedVoiceForEngine(engine) {
  const settings = window.userProfile?.settings || {};
  if (engine === 'kokoro') return String(settings.kokoroVoice || '');
  if (engine === 'pocket') return String(settings.pocketVoice || '');
  return String(settings.webVoice || '');
}
window._savedVoiceForEngine = _savedVoiceForEngine;

function _effectiveVoiceForEngine(engine) {
  const presetVoice = window.currentStory?.narrationPreset?.voice;
  const requested = (presetVoice && String(presetVoice).trim())
    || _savedVoiceForEngine(engine)
    || _defaultVoiceForEngine(engine);
  if (typeof window.resolveVoiceForEngine === 'function') {
    return window.resolveVoiceForEngine(engine, requested);
  }
  if (voicesForEngine(engine).length) {
    return coerceVoiceForEngine(engine, requested);
  }
  return requested || _defaultVoiceForEngine(engine);
}
window._effectiveVoiceForEngine = _effectiveVoiceForEngine;

function _voiceEngineControlValue() {
  // settings.voiceEngine is 'pocket' for Kokoro AND Pocket TTS.
  // The control value is the override (or 'auto') so a Kokoro device is not
  // shown — or persisted — as Pocket TTS.
  if (window.userProfile?.settings?.voiceEngine === 'webspeech') return 'webspeech';
  return readNarrationEngineOverride(localStorage) || 'auto';
}

export function switchReaderVoiceEngine(engineVal, silent = false) {
  if (!engineVal) {
    engineVal = _voiceEngineControlValue();
  }
  // The single Voice Engine control now carries the neural choice too, because
  // a separate "Narration engine" select said an overlapping thing and left the
  // reader guessing which one won. 'auto' / 'kokoro' are UI values: they run
  // the neural path, and which model that means is the narration override.
  // 'kitten' is a retired value a stale control or profile can still send; it
  // means "the lighter neural engine", which is Kokoro now.
  if (engineVal === 'kitten') engineVal = 'kokoro';
  if (engineVal === 'auto' || engineVal === 'kokoro' || engineVal === 'pocket') {
    writeNarrationEngineOverride(localStorage, engineVal === 'auto' ? null : engineVal);
    // Asking for a neural engine is asking to try it again, so lift the
    // session-only 'this engine could not load' flag rather than resolving
    // straight back to the device voice and looking like the control is dead.
    window._pocketNeuralEngineUnavailable = false;
    // Same reasoning for the automatic tier step-down: an explicit choice must
    // beat it, or the control looks dead to the one reader who disagreed with
    // it. Clearing the failed set means the chosen engine gets a real retry.
    //
    // Gated on `silent` because this function is ALSO the plumbing:
    // refreshVoiceSelectorForEngine calls it with silent=true just to rebuild
    // the voice list. Clearing unconditionally made the degrade path undo
    // itself -- it set the override, refreshed the selector to match, and that
    // refresh re-entered here and wiped the override it had just set. The
    // step-down looked like it worked (the notice fired) and changed nothing.
    if (!silent) {
      window._pocketRuntimeEngineOverride = null;
      window._failedNarrationEngines?.clear?.();
    }
    // Swapping the model set invalidates the running worker and its voice
    // registry; it is rebuilt on the next request.
    try { _resetPocketEngineForBackend(); } catch (_) {}
    _selectedVoiceEngineControlValue = engineVal;
    engineVal = 'pocket';
  } else if (engineVal === 'webspeech') {
    _selectedVoiceEngineControlValue = 'webspeech';
  }
  if (engineVal !== 'pocket' && engineVal !== 'webspeech') engineVal = 'pocket';
  const controlValue = _selectedVoiceEngineControlValue || engineVal;
  if (window.__prLegacyShell && !document.getElementById('voice-selector')) {
    // Retry with the UI value, not the collapsed 'pocket' neural flag.
    // Passing the collapsed value wrote a Pocket override and a Kitten
    // selection then vanished on the next tick.
    setTimeout(() => switchReaderVoiceEngine(controlValue, silent), 50);
    return;
  }

  if (window.isPlaying && !silent) {
    ui.say("Please pause the story first before changing the voice engine.", 4000);
    const prev = _voiceEngineControlValue();
    const globalSel = document.getElementById('voice-engine-select');
    if (globalSel) globalSel.value = prev;
    const playbarSel = document.getElementById('reader-engine-select');
    if (playbarSel) playbarSel.value = prev;
    return;
  }

  pausePlayback();
  if (!window.userProfile) window.userProfile = {};
  if (!window.userProfile.settings) window.userProfile.settings = {};
  window.userProfile.settings.voiceEngine = engineVal;

  const globalSel = document.getElementById('voice-engine-select');
  if (globalSel) globalSel.value = controlValue;
  const playbarSel = document.getElementById('reader-engine-select');
  if (playbarSel) playbarSel.value = controlValue;
  try { ui.engineControlsChanged(); } catch (_) {}

  const voiceSelector = document.getElementById('voice-selector');
  const neuralEngine = engineVal === 'pocket' ? _resolveActiveEngine() : engineVal;
  if (voiceSelector) {
    const neuralVoices = voicesForEngine(neuralEngine);
    if (neuralVoices.length) {
      const savedKey = 'kokoroVoice';
      const chosen = coerceVoiceForEngine(neuralEngine, window.userProfile?.settings?.[savedKey]);
      const byGender = (gender) => neuralVoices.filter((voice) => voice.gender === gender)
        .map((voice) => `<option value="${voice.id}"${voice.id === chosen ? ' selected' : ''}>`
          + `${voice.label}${voice.grade ? ` (${voice.grade})` : ''}</option>`).join('');
      voiceSelector.innerHTML =
        `<optgroup label="Female voices">${byGender('female')}</optgroup>`
        + `<optgroup label="Male voices">${byGender('male')}</optgroup>`;
      voiceSelector.value = chosen;
      if (window.userProfile?.settings) window.userProfile.settings[savedKey] = chosen;
    } else if (engineVal === 'pocket') {
      let savedVoice = window.userProfile?.settings?.pocketVoice || POCKET_DEFAULT_VOICE;
      if (typeof window.renderPocketVoiceOptions === 'function') {
        savedVoice = window.renderPocketVoiceOptions(voiceSelector, savedVoice);
      } else {
        // Label derived, never written out. This line said "Donald Malone -
        // American, Midwestern (Recommended)" against a value of POCKET_DEFAULT_VOICE
        // long after that voice was retired, so the fallback picker named one
        // narrator while a different one spoke.
        const fallbackLabel = window.getPocketVoiceLabel?.(POCKET_DEFAULT_VOICE) || POCKET_DEFAULT_VOICE;
        voiceSelector.innerHTML = `<option value="${POCKET_DEFAULT_VOICE}">${fallbackLabel}</option>`;
        voiceSelector.value = POCKET_DEFAULT_VOICE;
        savedVoice = POCKET_DEFAULT_VOICE;
      }
      window.userProfile.settings.pocketVoice = savedVoice;
    } else if (engineVal === 'webspeech' && 'speechSynthesis' in window) {
      const voices = window.speechSynthesis.getVoices();
      if (voices.length === 0) {
        window.speechSynthesis.onvoiceschanged = () => {
          _populateWebSpeechVoices(voiceSelector, window.speechSynthesis.getVoices());
        };
      } else {
        _populateWebSpeechVoices(voiceSelector, voices);
      }
    }
  }

  if (!silent) {
    // Mark that the user explicitly chose this engine so auto-detection
    // never overrides their deliberate choice in future sessions.
    window.userProfile.settings._engineManuallySet = true;
    if (typeof window.saveLocalData === 'function') window.saveLocalData();
    {
      ui.companion('virtue_bubble_wink');
      let label = engineVal === 'pocket' ? 'Pocket TTS' : 'Device';
      ui.say(`Switched to ${label} voice. Well? How do I sound?`, 4000);
    }
  }

  if (!silent) {
    ui.say("Voice engine changed. Recaching audio... Playback will unlock as soon as the starting buffer is ready.", 5000);
    if (engineVal === 'pocket') {
      if (typeof window.startCaching === 'function') window.startCaching('Normal');
      else if (window.BufferManager) window.BufferManager.start();
    }
  }
}

window.onVoiceSelectionChange = function(newVoice, options = {}) {
  // Kokoro voices are a separate namespace stored under their own setting.
  // Falling through to the Pocket path would canonicalise a Kokoro id against
  // the Pocket voice list and quietly rewrite it to donald_malone.
  const neuralEngine = isKokoroVoice(newVoice) ? 'kokoro' : null;
  if (neuralEngine) {
    const savedKey = 'kokoroVoice';
    const label = 'Kokoro';
    if (window.isPlaying) {
      ui.say('Please pause the story first before changing the voice.', 4000);
      const sel = document.getElementById('voice-selector');
      if (sel) sel.value = coerceVoiceForEngine(neuralEngine, window.userProfile?.settings?.[savedKey]);
      return;
    }
    if (!window.userProfile) window.userProfile = {};
    if (!window.userProfile.settings) window.userProfile.settings = {};
    window.userProfile.settings[savedKey] = newVoice;
    window.saveLocalData?.();
    ui.notify(`${label} voice updated.`);
    return;
  }
  if (window.isPlaying) {
    ui.say("Please pause the story first before changing the voice.", 4000);
    const engine = window.userProfile?.settings?.voiceEngine || 'pocket';
    const prev = engine === 'pocket' ? (window.userProfile?.settings?.pocketVoice || POCKET_DEFAULT_VOICE) : (window.userProfile?.settings?.webVoice || '');
    const sel = document.getElementById('voice-selector');
    if (sel) sel.value = prev;
    return;
  }

  if (!window.userProfile) window.userProfile = {};
  if (!window.userProfile.settings) window.userProfile.settings = {};
  const engine = window.userProfile.settings.voiceEngine || 'pocket';
  const prevVoice = engine === 'pocket'
    ? (window.userProfile.settings.pocketVoice || POCKET_DEFAULT_VOICE)
    : (window.userProfile.settings.webVoice || '');
  const cleanNewVoice = engine === 'pocket' && typeof window.canonicalPocketVoice === 'function'
    ? window.canonicalPocketVoice(newVoice)
    : newVoice;

  // Switching voice re-synthesizes the loaded story in the new voice — warn
  // first so a long recache is never a surprise. Previously cached voices are
  // kept, so the user can switch back without re-caching that one.
  if (window.currentStory && cleanNewVoice !== prevVoice && options.confirm !== false) {
    const ok = window.confirm(
      "Changing the voice will re-cache this story in the new voice.\n\n" +
      "Playback unlocks as soon as a short starting buffer is ready. " +
      "Your previously cached voices are kept.\n\nSwitch voice?"
    );
    if (!ok) {
      const sel = document.getElementById('voice-selector');
      if (sel) sel.value = prevVoice;
      return;
    }
  }

  if (engine === 'pocket') {
    window.userProfile.settings.pocketVoice = cleanNewVoice;
    window.userProfile.settings.pocketVoiceChosen = true;
  }
  else window.userProfile.settings.webVoice = cleanNewVoice;

  if (typeof window.saveLocalData === 'function') window.saveLocalData();

  // options.recache === false: the v2 player renders ahead of the cursor in the
  // new voice by itself. Starting a whole-story job here as well meant every
  // tap in the voice list queued a full render of the story (six voices tried,
  // six stories' worth of audio), competing with the paragraph being listened
  // to and marking the story "saved for offline" in a voice nobody kept.
  if (window.currentStory && options.recache === false) return;
  if (window.currentStory) {
    ui.say("Voice changed - re-caching this story. Playback will unlock when the starting buffer is ready.", 5000);
    if (engine === 'pocket') {
      if (typeof window.startCaching === 'function') window.startCaching('Normal');
      else if (window.BufferManager) window.BufferManager.start();
    }
  } else {
    ui.say("Voice setting updated.", 3000);
  }
};
window.switchReaderVoiceEngine = switchReaderVoiceEngine;

// The voice list was only ever built inside switchReaderVoiceEngine, so it was
// populated when the engine CHANGED and never when a story was simply opened in
// a session that was already on Kokoro — which is why the reader showed an empty
// voice dropdown. Re-running the same engine resolution on story load fixes it
// without duplicating the list-building logic.
window.refreshVoiceSelectorForEngine = function refreshVoiceSelectorForEngine() {
  try { switchReaderVoiceEngine(_voiceEngineControlValue(), true); } catch (_) {}
};

function _populateWebSpeechVoices(selectEl, voices) {
  const englishVoices = voices.filter(v => v.lang.startsWith('en'));
  const displayVoices = englishVoices.length > 0 ? englishVoices : voices;
  selectEl.innerHTML = '';

  displayVoices.forEach(v => {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = `${v.name}(${v.lang})`;
    selectEl.appendChild(opt);
  });
}

export function saveBookmark() {
  if (!window.currentStory || !window.userProfile?.library) return;
  const storyRef = window.currentStory.storyKey || window.getStoryStableKey?.(window.currentStory) || window.currentStory.title;
  const libStory = window.findLibraryStoryByRef?.(storyRef, window.userProfile.library);

  if (libStory) {
    libStory.progressChapter = window.currentChapterIndex;
    libStory.progressParagraph = window.currentParagraphIndex;
    if (typeof window.stampStorySyncField === 'function') window.stampStorySyncField(libStory, 'progress');
    libStory.lastRead = Date.now();
    if (!libStory.bookmarks) libStory.bookmarks = [];

    const chIdx = window.currentChapterIndex;
    const pIdx = window.currentParagraphIndex;

    if (!libStory.bookmarks.find(b => b.c === chIdx && b.p === pIdx)) {
      const chap = window.currentStory.chapters[chIdx];
      const text = (chap && chap.paragraphs && chap.paragraphs[pIdx]) ? chap.paragraphs[pIdx].substring(0, 100) + '...' : 'Bookmark';
      const bookmarkStamp = Date.now();
      libStory.bookmarks.push({ id: `b_${chIdx}_${pIdx}_${bookmarkStamp}`, c: chIdx, p: pIdx, t: text, ts: bookmarkStamp, updatedAt: bookmarkStamp, label: '', note: '' });
      if (libStory.bookmarks.length > 50) libStory.bookmarks.shift();
      if (typeof window.stampStorySyncField === 'function') window.stampStorySyncField(libStory, 'bookmarks');
    }

    if (typeof window.saveLocalData === 'function') window.saveLocalData();
    ui.progressChanged();
    ui.bookmarksChanged();

    if (window.userProfile?.stats) {
      if (typeof window.setDeviceStatFlag === 'function') window.setDeviceStatFlag('firstBookmark');
      else window.userProfile.stats.firstBookmark = 1;
      if (typeof window.checkForNewAchievements === 'function') window.checkForNewAchievements();
    }

    ui.companion('virtue_favorite_story');
    ui.say("Bookmark saved! I'll remember where we left off.", 4000);
  }
}
window.saveBookmark = saveBookmark;

// ── Non-story paragraphs ────────────────────────────────────────────────────
// The one detector for paragraphs that are not story: author's notes, export
// metadata, bare links, separators, title and author echoes. Playback, the
// lookahead, the starting runway and the offline cacher all skip exactly what
// this returns true for.
//
// It lived in ui_controller.js, which the v2 rebuild deleted, and the two
// callers fell back to "skip only empty paragraphs" without anything failing:
// narration simply started reading the metadata aloud. It belongs to
// narration, so it lives here now and cannot be lost with a UI again.
// ── Author-note detection ──────────────────────────────────────────────────
// Design rule: false-positives (reading a real note as story) are ACCEPTABLE.
// False-negatives (skipping real story content) are NOT acceptable.
// Only return true when confidence is very high.  If in doubt, return false.
export function isMetaParagraph(text, storyTitle = null, chapterTitle = null, storyAuthor = null) {
  if (!text || !text.trim()) return true; // empty
  const raw   = text.trim();
  const lower = raw.toLowerCase();

  // ── Tier 1: Unambiguous structural markers ──────────────────────────────
  // These patterns appear exclusively in author notes / metadata, never in prose.

  // Explicit A/N headers (all common variants)
  if (/^a\/n\b/i.test(raw))                          return true; // A/N: or A/N -
  if (/^\[a\/n\]/i.test(raw))                         return true; // [A/N]
  if (/^\(a\/n\)/i.test(raw))                         return true; // (A/N)
  if (/^~a\/n~/i.test(raw))                           return true; // ~A/N~
  if (/^\*+a\/n\*+/i.test(raw))                       return true; // *A/N* **A/N**
  if (/^author['']?s?\s+note/i.test(raw))             return true; // Author's Note / Author Note:
  if (/^note from (the )?author/i.test(raw))          return true;
  if (/^from (the )?author\b/i.test(raw))             return true;

  // AO3 chapter-note section headers
  if (/^notes?:\s/i.test(raw) && raw.length < 600)   return true; // "Notes: ..." header block
  if (/^end\s*notes?:/i.test(raw))                    return true;
  if (/^chapter\s+notes?:/i.test(raw))                return true;
  if (/^beginning\s+notes?:/i.test(raw))              return true;

  // Fanfic disclaimer boilerplate
  if (/^disclaimer:/i.test(raw) && raw.length < 500) return true;
  if (/^summary:/i.test(raw))                         return true;
  if (/^title:\s/i.test(raw))                         return true;

  // Story / export metadata lines
  if (lower.startsWith('content warning') || lower.startsWith('cw:') || lower.startsWith('tw:'))   return true;
  if (lower.startsWith('status:'))                                        return true;
  if (lower.startsWith('published:') && raw.length < 80)                 return true;
  if (lower.startsWith('updated:')   && raw.length < 80)                 return true;
  if (lower.startsWith('words:')     && raw.length < 80)                 return true;
  if (lower.startsWith('original source:'))                               return true;
  if (lower.startsWith('exported with the assistance of'))                return true;
  if (lower.startsWith('fichub.net'))                                     return true;
  if (lower.startsWith('http://') || lower.startsWith('https://'))       return true;
  if (/^[=\-\*_~]{3,}$/.test(raw))                                       return true; // --- === ~~~

  // ── Tier 2: Story / chapter title echoes ────────────────────────────────
  // Very short paragraph that IS essentially just the title
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normText = norm(lower);
  if (storyTitle) {
    const nt = norm(storyTitle);
    if (nt.length >= 3 && normText === nt) return true;
    if (nt.length >= 3 && normText.startsWith(nt) && normText.length <= nt.length + 8) return true;
  }
  if (chapterTitle) {
    const nc = norm(chapterTitle);
    if (nc.length >= 3 && normText === nc) return true;
    if (nc.length >= 3 && normText.startsWith(nc) && normText.length <= nc.length + 8) return true;
    // AO3/PDF exports often emit "Chapter 1" as a separate line immediately
    // before the fuller "Chapter 1: Title" heading.
    if (/^(chapter|part|book)\s+(?:\d+|[ivxlcdm]+)$/i.test(raw)
        && nc.startsWith(normText)) return true;
  }
  if (storyAuthor) {
    const na = norm(storyAuthor);
    if (na.length >= 3 && normText === na) return true;
  }

  // ── Tier 3: Multi-signal detection for SHORT paragraphs only ────────────
  // Only applied to paragraphs ≤ 75 words.  Requires 2 independent signals
  // from different signal groups so a single phrase in story dialogue can't
  // accidentally trip the filter.
  const wordCount = lower.split(/\s+/).filter(Boolean).length;
  if (wordCount <= 75) {
    let hits = 0;

    // Group A – Direct reader address
    if (/\b(dear readers?|hello (everyone|all|guys|folks)|hey (everyone|all|guys|folks)|hi (everyone|all|guys|folks))\b/.test(lower)) hits++;

    // Group B – Explicit thanks-for-reading phrasing
    if (/\bthank(s| you) (so much )?for (reading|your support|the kudos|all the)\b/.test(lower)) hits++;

    // Group C – Beta / editing acknowledgement
    if (/\b(beta.?read(er|ers|ing)?|proofread(er|ers|ing)?|edited by|my beta)\b/.test(lower)) hits++;

    // Group D – Comment / kudos call-to-action
    if (/\b(leave a comment|drop (a|some) kudos?|let me know (what|in the)|your thoughts( and| below| are))\b/.test(lower)) hits++;

    // Group E – Author's own publishing meta
    if (/\b(cross.?post(ed|ing)?|next chapter (will|should|is)|see you (next|in the next)|until next (chapter|time|update))\b/.test(lower)) hits++;

    // Group F – Self-referential social / platform links in an author context
    if (/\b(find me (on|at)|follow me (on|at)|my (tumblr|twitter|instagram|ao3 profile))\b/.test(lower)) hits++;

    if (hits >= 2) return true;
  }

  return false;
}

window.isMetaParagraph = isMetaParagraph;

function _isMetaParagraph(text) {
  // The current story and chapter give the detector its title-echo context.
  const story = window.currentStory;
  const chapTitle = (story && story.chapters && story.chapters[window.currentChapterIndex])
    ? story.chapters[window.currentChapterIndex].title
    : null;
  return isMetaParagraph(text, story ? story.title : null, chapTitle, story ? story.author : null);
}

/**
 * PCM -> 16-bit mono WAV.
 *
 * `fadeInSec` applies a raised-cosine onset ramp to the head of the clip. It
 * replaces the old Web Audio gain ramp (_applyEmotionBoundaryFade), which could
 * never run on mobile: the gain nodes it needed were created by
 * _setupAudioRouting, which was deliberately skipped on phones because routing
 * narration through an AudioContext makes iOS suspend it on screen lock. So
 * every iPhone heard an abrupt timbre step at each emotion change while desktop
 * heard it smoothed. Shaping the samples themselves works identically on both
 * platforms and survives the direct-media-element path.
 *
 * Raised cosine rather than linear: a linear ramp has a discontinuous first
 * derivative at both ends, which is faintly audible as a click on a voice
 * onset. The old implementation got away with linear because it was applied to
 * a gain node rather than to the waveform.
 */
function _encodeWAV(samples, sampleRate, { fadeInSec = 0 } = {}) {
  const bytesPerSample = 2;
  const buffer = new ArrayBuffer(44 + samples.length * bytesPerSample);
  const view = new DataView(buffer);

  const ws = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  ws(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * bytesPerSample, true);
  ws(8, 'WAVE');
  ws(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  ws(36, 'data');
  view.setUint32(40, samples.length * bytesPerSample, true);

  // Never ramp across more than the clip itself, however short it is.
  const fadeSamples = Math.min(
    samples.length,
    Math.max(0, Math.round((Number(fadeInSec) || 0) * sampleRate)),
  );

  const int16 = new Int16Array(buffer, 44);
  for (let i = 0; i < samples.length; i++) {
    let s = Math.max(-1, Math.min(1, samples[i]));
    if (i < fadeSamples) {
      s *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeSamples);
    }
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}
export function _updateMediaSessionMetadata() {
  _updateMediaSession(Boolean(window.isPlaying));
}
window._updateMediaSessionMetadata = _updateMediaSessionMetadata;
