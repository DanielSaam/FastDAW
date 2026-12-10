// Mastering-Presets: Werk-Presets als Startpunkte und eigene, gespeicherte Stellungen.
// Ein Preset setzt die ganze Konsole (Input, EQ, Comp, Stereo, Limiter) und das Lautheitsziel.
// FX-Rack und die andere A/B-Stellung bleiben, so lässt sich ein Preset gegen die alte Stellung hören.
import {
  type BusComp,
  type EqChannel,
  type MasterBus,
  type MasterSnapshot,
  MASTER_EQ_BANDS,
  loudnessTarget,
  normalizeSnapshot,
  takeSnapshot,
} from './master';

/** Klangbild, an dem der Assistent misst: Abweichung (dB) vom neutralen Spektrum */
export interface PresetStyle {
  /** Bässe 40–120 Hz */
  low: number;
  /** Höhen 8–16 kHz */
  high: number;
}

export interface MasterPreset {
  /** Werk-Presets: feste id; eigene: 'user:<Name>' */
  id: string;
  name: string;
  /** Kurzbeschreibung im Menü */
  hint: string;
  target: string;
  style: PresetStyle;
  snap: MasterSnapshot;
}

type Band = [gain: number, freq: number, ch?: EqChannel];

interface Def {
  id: string;
  name: string;
  hint: string;
  target: string;
  style: PresetStyle;
  trim?: number;
  hpf: number;
  bands: [Band, Band, Band, Band];
  comp: Partial<BusComp> | null;
  width: { amount: number; bassMono: number } | null;
  limiter: { gain: number; ceiling: number };
}

const DEFS: Def[] = [
  {
    id: 'neutral', name: 'NEUTRAL', hint: 'Nur Limiter, sonst nichts', target: 'stream', style: { low: 0, high: 0 },
    hpf: 0, bands: [[0, 60], [0, 300], [0, 3000], [0, 12000]], comp: null, width: null,
    limiter: { gain: 0, ceiling: -1 },
  },
  {
    id: 'stream', name: 'STREAMING SAUBER', hint: 'Dezent, −14 LUFS', target: 'stream', style: { low: 0, high: 0 },
    hpf: 20, bands: [[0.5, 60], [-1, 300], [0, 3000], [1, 12000]],
    comp: { threshold: -14, ratio: 2, attack: 30, release: 0, mix: 100, scHpf: true }, width: { amount: 105, bassMono: 100 },
    limiter: { gain: 4, ceiling: -1 },
  },
  {
    id: 'pop', name: 'POP GLÄNZEND', hint: 'Luftige Höhen, breit', target: 'stream', style: { low: 1, high: 1.5 },
    hpf: 20, bands: [[1, 80], [-1, 400], [0.5, 3000], [2, 14000]],
    comp: { threshold: -14, ratio: 2, attack: 10, release: 0, mix: 100, scHpf: true }, width: { amount: 115, bassMono: 100 },
    limiter: { gain: 5, ceiling: -1 },
  },
  {
    id: 'rap', name: 'RAP LAUT', hint: 'Fetter Bass, laut (−9)', target: 'club', style: { low: 3, high: 1 },
    hpf: 25, bands: [[2, 60, 'm'], [-1.5, 250], [1, 3000, 'm'], [1.5, 12000]],
    comp: { threshold: -16, ratio: 4, attack: 10, release: 0, mix: 70, scHpf: true }, width: { amount: 110, bassMono: 150 },
    limiter: { gain: 8, ceiling: -0.3 },
  },
  {
    id: 'vocal', name: 'GESANG OFFEN', hint: 'Stimme vorn, wenig Mulm', target: 'stream', style: { low: -1, high: 1 },
    hpf: 30, bands: [[-0.5, 100], [-1.5, 300], [1.5, 2500, 'm'], [1.5, 12000]],
    comp: { threshold: -12, ratio: 2, attack: 30, release: 0, mix: 80, scHpf: true }, width: { amount: 110, bassMono: 120 },
    limiter: { gain: 4, ceiling: -1 },
  },
  {
    id: 'rock', name: 'ROCK DRUCKVOLL', hint: 'Parallel-Comp, Biss', target: 'stream', style: { low: 1, high: 0.5 },
    hpf: 25, bands: [[1, 100], [-1, 400], [1.5, 2500], [1, 10000]],
    comp: { threshold: -14, ratio: 4, attack: 30, release: 0.3, mix: 60, scHpf: true }, width: { amount: 110, bassMono: 120 },
    limiter: { gain: 6, ceiling: -1 },
  },
  {
    id: 'club', name: 'EDM / CLUB', hint: 'Bass mono, sehr laut', target: 'club', style: { low: 3, high: 1.5 },
    hpf: 25, bands: [[1.5, 50, 'm'], [-1, 300], [0, 3000], [1.5, 12000]],
    comp: { threshold: -12, ratio: 4, attack: 30, release: 0.3, mix: 100, scHpf: true }, width: { amount: 120, bassMono: 150 },
    limiter: { gain: 9, ceiling: -0.3 },
  },
  {
    id: 'lofi', name: 'LO-FI WARM', hint: 'Dunkel, schmal, weich', target: 'stream', style: { low: 1.5, high: -5 },
    hpf: 40, bands: [[1.5, 100], [1, 400], [-2, 4000], [-4, 8000]],
    comp: { threshold: -18, ratio: 4, attack: 10, release: 0, mix: 70, scHpf: false }, width: { amount: 85, bassMono: 200 },
    limiter: { gain: 5, ceiling: -1 },
  },
  {
    id: 'acoustic', name: 'AKUSTIK NATÜRLICH', hint: 'Viel Dynamik, −16 LUFS', target: 'apple', style: { low: -0.5, high: 0.5 },
    hpf: 25, bands: [[0, 60], [-1, 250], [0, 3000], [1, 14000]],
    comp: { threshold: -10, ratio: 2, attack: 30, release: 0, mix: 50, scHpf: true }, width: null,
    limiter: { gain: 2, ceiling: -1 },
  },
  {
    id: 'speech', name: 'SPRACHE / PODCAST', hint: 'Verständlich, Rundfunk −23', target: 'broadcast', style: { low: -6, high: -1 },
    hpf: 80, bands: [[0, 60], [-1, 250], [2, 3000, 'm'], [0, 12000]],
    comp: { threshold: -20, ratio: 4, attack: 10, release: 0, mix: 100, scHpf: true }, width: { amount: 80, bassMono: 300 },
    limiter: { gain: 0, ceiling: -1 },
  },
];

function build(d: Def): MasterPreset {
  const raw = {
    input: { trim: d.trim ?? 0, phaseL: false, phaseR: false },
    eq: {
      on: true,
      hpf: d.hpf,
      bands: d.bands.map(([gain, freq, ch], i) => ({ gain, freq: freq ?? MASTER_EQ_BANDS[i].def, ch: ch ?? 'ms' })),
    },
    comp: d.comp ? { on: true, makeup: 0, ...d.comp } : { on: false },
    width: d.width ? { on: true, ...d.width } : { on: false },
    limiter: { on: true, ...d.limiter },
    preset: d.name,
  };
  return { id: d.id, name: d.name, hint: d.hint, target: d.target, style: d.style, snap: normalizeSnapshot(raw) };
}

export const FACTORY_PRESETS: MasterPreset[] = DEFS.map(build);

/** Neutrales Klangbild (wenn kein Preset gewählt ist) */
export const NEUTRAL_STYLE: PresetStyle = { low: 0, high: 0 };

/** Preset laden: ganze Stellung + Ziel; Rack und die andere A/B-Stellung bleiben */
export function applyPreset(m: MasterBus, p: MasterPreset): void {
  Object.assign(m, JSON.parse(JSON.stringify(p.snap)) as MasterSnapshot);
  m.preset = p.name;
  m.target = loudnessTarget(p.target).id;
}

/** Preset aus der aktuellen Stellung (zum Speichern) */
export function presetFrom(m: MasterBus, name: string): MasterPreset {
  const snap = takeSnapshot(m);
  snap.preset = name;
  return { id: `user:${name}`, name, hint: 'Eigenes Preset', target: m.target, style: NEUTRAL_STYLE, snap };
}

/** Weicht die Konsole vom geladenen Preset ab? */
export function presetModified(m: MasterBus, p: MasterPreset | undefined): boolean {
  if (!p) return false;
  const cur = takeSnapshot(m);
  cur.preset = p.snap.preset;
  return JSON.stringify(cur) !== JSON.stringify(p.snap) || m.target !== p.target;
}

// ---------- eigene Presets (für alle Sessions, im Browser gespeichert) ----------

const KEY = 'fastdaw.masterPresets';
export const MAX_USER_PRESETS = 40;

export function loadUserPresets(store: Pick<Storage, 'getItem'> = localStorage): MasterPreset[] {
  try {
    const raw = JSON.parse(store.getItem(KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x): x is { name: string; target?: unknown; snap?: unknown } => !!x && typeof (x as { name?: unknown }).name === 'string')
      .slice(0, MAX_USER_PRESETS)
      .map((x) => {
        const name = x.name.slice(0, 24);
        const snap = normalizeSnapshot(x.snap);
        snap.preset = name;
        return { id: `user:${name}`, name, hint: 'Eigenes Preset', target: loudnessTarget(String(x.target ?? '')).id, style: NEUTRAL_STYLE, snap };
      });
  } catch {
    return [];
  }
}

export function saveUserPresets(list: MasterPreset[], store: Pick<Storage, 'setItem'> = localStorage): void {
  store.setItem(KEY, JSON.stringify(list.slice(0, MAX_USER_PRESETS).map((p) => ({ name: p.name, target: p.target, snap: p.snap }))));
}

/** Eigenes Preset speichern (gleicher Name ersetzt) */
export function storeUserPreset(list: MasterPreset[], p: MasterPreset): MasterPreset[] {
  const rest = list.filter((x) => x.name !== p.name);
  return [...rest, p].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_USER_PRESETS);
}

/** Preset zum Namen in der Stellung finden (Werk vor eigenen) */
export function findPreset(name: string, user: MasterPreset[]): MasterPreset | undefined {
  if (!name) return undefined;
  return FACTORY_PRESETS.find((p) => p.name === name) ?? user.find((p) => p.name === name);
}
