// Which devices Pocket Reader supports, and how that is worked out.
//
// The floor (owner, 2026-11-30): an iPhone 16 or newer, or a comparable Android
// phone -- a 2024-or-newer flagship with 8 GB of memory. iPads need 8 GB too (an M
// chip or the A17 Pro). Computers are not gated.
//
// A browser is told very little. Chrome gives the model through Client Hints.
// Safari gives only a screen size, and three sizes are shared by phones on both
// sides of the floor, so on those the reader is asked once. A size that belongs
// only to older phones is refused, but never finally: a newer iPhone with Display
// Zoom on reports an older phone's size, so the reader can say which one it is.
//
// Pure data and functions: no storage, no navigator, no imports.

export const CATALOG_VERSION = 'catalog-v14';
export const SUPPORT_FLOOR_YEAR = 2024;
export const SUPPORT_FLOOR_RAM_GB = 8;

// `geometry` is the CSS logical size as min-x-max. Exact matches only.
const IPHONES = [
  { id: 'iphone-x', label: 'iPhone X', ramGb: 3, geometry: '375x812', year: 2017 },
  { id: 'iphone-xs', label: 'iPhone XS', ramGb: 4, geometry: '375x812', year: 2018 },
  { id: 'iphone-xr', label: 'iPhone XR', ramGb: 3, geometry: '414x896', year: 2018 },
  { id: 'iphone-xs-max', label: 'iPhone XS Max', ramGb: 4, geometry: '414x896', year: 2018 },
  { id: 'iphone-11', label: 'iPhone 11', ramGb: 4, geometry: '414x896', year: 2019 },
  { id: 'iphone-11-pro', label: 'iPhone 11 Pro', ramGb: 4, geometry: '375x812', year: 2019 },
  { id: 'iphone-11-pro-max', label: 'iPhone 11 Pro Max', ramGb: 4, geometry: '414x896', year: 2019 },
  { id: 'iphone-se-2', label: 'iPhone SE (2nd generation)', ramGb: 3, geometry: '375x667', year: 2020 },
  { id: 'iphone-se-3', label: 'iPhone SE (3rd generation)', ramGb: 4, geometry: '375x667', year: 2022 },
  { id: 'iphone-12-mini', label: 'iPhone 12 mini', ramGb: 4, geometry: '375x812', year: 2020 },
  { id: 'iphone-12', label: 'iPhone 12', ramGb: 4, geometry: '390x844', year: 2020 },
  { id: 'iphone-12-pro', label: 'iPhone 12 Pro', ramGb: 6, geometry: '390x844', year: 2020 },
  { id: 'iphone-12-pro-max', label: 'iPhone 12 Pro Max', ramGb: 6, geometry: '428x926', year: 2020 },
  { id: 'iphone-13-mini', label: 'iPhone 13 mini', ramGb: 4, geometry: '375x812', year: 2021 },
  { id: 'iphone-13', label: 'iPhone 13', ramGb: 4, geometry: '390x844', year: 2021 },
  { id: 'iphone-13-pro', label: 'iPhone 13 Pro', ramGb: 6, geometry: '390x844', year: 2021 },
  { id: 'iphone-13-pro-max', label: 'iPhone 13 Pro Max', ramGb: 6, geometry: '428x926', year: 2021 },
  { id: 'iphone-14', label: 'iPhone 14', ramGb: 6, geometry: '390x844', year: 2022 },
  { id: 'iphone-14-plus', label: 'iPhone 14 Plus', ramGb: 6, geometry: '428x926', year: 2022 },
  { id: 'iphone-14-pro', label: 'iPhone 14 Pro', ramGb: 6, geometry: '393x852', year: 2022 },
  { id: 'iphone-14-pro-max', label: 'iPhone 14 Pro Max', ramGb: 6, geometry: '430x932', year: 2022 },
  { id: 'iphone-15', label: 'iPhone 15', ramGb: 6, geometry: '393x852', year: 2023 },
  { id: 'iphone-15-plus', label: 'iPhone 15 Plus', ramGb: 6, geometry: '430x932', year: 2023 },
  { id: 'iphone-15-pro', label: 'iPhone 15 Pro', ramGb: 8, geometry: '393x852', year: 2023 },
  { id: 'iphone-15-pro-max', label: 'iPhone 15 Pro Max', ramGb: 8, geometry: '430x932', year: 2023 },
  { id: 'iphone-16e', label: 'iPhone 16e', ramGb: 8, geometry: '390x844', year: 2025 },
  { id: 'iphone-16', label: 'iPhone 16', ramGb: 8, geometry: '393x852', year: 2024 },
  { id: 'iphone-16-plus', label: 'iPhone 16 Plus', ramGb: 8, geometry: '430x932', year: 2024 },
  { id: 'iphone-16-pro', label: 'iPhone 16 Pro', ramGb: 8, geometry: '402x874', year: 2024 },
  { id: 'iphone-16-pro-max', label: 'iPhone 16 Pro Max', ramGb: 8, geometry: '440x956', year: 2024 },
  { id: 'iphone-17e', label: 'iPhone 17e', ramGb: 8, geometry: '390x844', year: 2026 },
  { id: 'iphone-17', label: 'iPhone 17', ramGb: 8, geometry: '402x874', year: 2025 },
  { id: 'iphone-air', label: 'iPhone Air', ramGb: 12, geometry: '420x912', year: 2025 },
  { id: 'iphone-17-pro', label: 'iPhone 17 Pro', ramGb: 12, geometry: '402x874', year: 2025 },
  { id: 'iphone-17-pro-max', label: 'iPhone 17 Pro Max', ramGb: 12, geometry: '440x956', year: 2025 },
].map((entry) => ({ ...entry, platform: 'ios', kind: 'iphone' }));

const IPADS = [
  { id: 'ipad-pro-m', label: 'iPad Pro (M1 or newer)', ramGb: 8, year: 2021 },
  { id: 'ipad-air-m', label: 'iPad Air (M1 or newer)', ramGb: 8, year: 2022 },
  { id: 'ipad-mini-a17', label: 'iPad mini (A17 Pro, 2024 or newer)', ramGb: 8, year: 2024 },
  { id: 'ipad-older', label: 'Another iPad', ramGb: 4, year: 2019 },
].map((entry) => ({ ...entry, platform: 'ios', kind: 'ipad', geometry: '' }));

// What a reader can answer when the browser cannot say.
const DECLARED = [
  { id: 'iphone-newer', label: 'Another iPhone, 16 or newer', ramGb: 8, year: 2024, platform: 'ios', kind: 'iphone', geometry: '' },
  { id: 'iphone-older', label: 'Another iPhone, older than 16', ramGb: 4, year: 2020, platform: 'ios', kind: 'iphone', geometry: '' },
  { id: 'android-flagship', label: 'A 2024 or newer flagship, 8 GB or more', ramGb: 8, year: 2024, platform: 'android', kind: 'android', geometry: '' },
  { id: 'android-older', label: 'Something older or smaller', ramGb: 4, year: 2020, platform: 'android', kind: 'android', geometry: '' },
];

export const DEVICE_CATALOG = Object.freeze([...IPHONES, ...IPADS, ...DECLARED]);
const BY_ID = new Map(DEVICE_CATALOG.map((entry) => [entry.id, entry]));

export function deviceById(id) {
  return BY_ID.get(String(id || '')) || null;
}

// An iPad is judged on memory alone: the 2021 Pro is as capable as the phones
// the floor is set at.
export function isSupportedEntry(entry) {
  if (!entry) return false;
  if (entry.ramGb < SUPPORT_FLOOR_RAM_GB) return false;
  return entry.kind === 'ipad' || entry.year >= SUPPORT_FLOOR_YEAR;
}

export function geometryKey(width, height) {
  const w = Math.round(Number(width) || 0);
  const h = Math.round(Number(height) || 0);
  if (!w || !h) return '';
  return `${Math.min(w, h)}x${Math.max(w, h)}`;
}

// Every iPhone that ships this exact logical size.
export function iphonesForGeometry(key) {
  const wanted = String(key || '');
  if (!wanted) return [];
  return IPHONES.filter((entry) => entry.geometry === wanted);
}

// 'supported', 'unsupported' or 'unknown' for a Client Hints model string
// ("Pixel 9 Pro", "SM-S928B"). Only families whose numbering says which year a
// phone is from are decided; anything else is left to the memory it reports and
// to the reader.
export function androidModelSupport(modelText) {
  const m = String(modelText || '').trim();
  if (!m) return 'unknown';
  const decide = (ok) => (ok ? 'supported' : 'unsupported');

  const pixel = m.match(/\bpixel\s*(\d+)(a)?\b/i);
  if (pixel) return decide(Number(pixel[1]) >= 9);
  if (/\bpixel\b.*\bfold\b/i.test(m)) return 'unsupported';

  // Galaxy: S24 is SM-S92x and S24 FE SM-S721; Fold6 and Flip6 are SM-F956 and
  // SM-F741. The S21 generation and older are SM-G.
  const galaxy = m.match(/\bsm-([a-z])(\d{3})/i);
  if (galaxy) {
    const [, line, digits] = galaxy;
    const n = Number(digits);
    const series = line.toUpperCase();
    if (series === 'S') return decide((n >= 921 && n <= 999) || (n >= 721 && n <= 799));
    if (series === 'F' && n >= 900) return decide(n >= 956);
    if (series === 'F' && n >= 700 && n < 800) return decide(n >= 741);
    if (series === 'X' || series === 'T') return 'unknown';
    return 'unsupported';
  }

  const series = [
    [/\bxiaomi\s*(\d{1,2})\b/i, 14],
    [/\boneplus\s*(\d{1,2})\b/i, 12],
    [/\bvivo\s*x(\d{2,3})\b/i, 100],
    [/\bfind\s*x(\d)\b/i, 7],
  ];
  for (const [pattern, floor] of series) {
    const hit = m.match(pattern);
    if (hit) return decide(Number(hit[1]) >= floor);
  }
  if (/moto\s*g|redmi|poco|realme\s*[cn]|infinix|tecno|itel|nokia|\bblu\b|umidigi|\btcl\b|oppo\s*a\d|vivo\s*y\d|oneplus\s*nord/i.test(m)) return 'unsupported';
  return 'unknown';
}

// The whole decision.
//   status: 'supported' | 'unsupported' | 'ask'
//   options: what to offer when asking (and when a refusal is contested)
export function deviceSupport({ platform = '', isIpad = false, screenWidth = 0, screenHeight = 0, model = '', deviceMemory = 0, declaredId = '' } = {}) {
  if (platform !== 'ios' && platform !== 'android') return { status: 'supported', label: '', options: [] };
  const pick = (entries) => entries.map(({ id, label }) => ({ id, label }));
  const same = platform === 'ios' && !isIpad ? iphonesForGeometry(geometryKey(screenWidth, screenHeight)) : [];
  const options = platform === 'android'
    ? pick(DECLARED.filter((entry) => entry.platform === 'android'))
    : isIpad
      ? pick(IPADS)
      : pick([...same.slice().sort((a, b) => b.year - a.year), ...DECLARED.filter((entry) => entry.platform === 'ios')]);

  const declared = deviceById(declaredId);
  if (declared && declared.platform === platform) {
    return { status: isSupportedEntry(declared) ? 'supported' : 'unsupported', label: DECLARED.includes(declared) ? '' : declared.label, options };
  }
  if (platform === 'android') {
    const known = androidModelSupport(model);
    if (known !== 'unknown') return { status: known, label: String(model), options };
    const memory = Number(deviceMemory) || 0;
    if (memory > 0 && memory < SUPPORT_FLOOR_RAM_GB) return { status: 'unsupported', label: String(model), options };
    return { status: 'ask', label: String(model), options };
  }
  if (isIpad) return { status: 'ask', label: '', options };
  // A size no listed phone has is a newer phone than this list.
  if (!same.length) {
    const small = Math.min(Number(screenWidth) || 0, Number(screenHeight) || 0);
    return { status: small > 0 && small < 375 ? 'unsupported' : 'supported', label: '', options };
  }
  if (same.every(isSupportedEntry)) return { status: 'supported', label: '', options };
  if (!same.some(isSupportedEntry)) return { status: 'unsupported', label: '', options };
  return { status: 'ask', label: '', options };
}
