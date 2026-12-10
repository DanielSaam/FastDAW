// Master-Sektion (Mastering-Konsole): Eingang, M/S-EQ, Bus-Kompressor, FX-Rack, Stereo und Limiter.
//
//   Summe ─ INPUT ─ EQ ─ BUS COMP ─ FX-Rack ─ STEREO ─ Master-Fader ─ LIMIT ─ Meter / Export ─ MONO
//
// INPUT (Trim, Phasendreher) rechnet immer, alle anderen Stufen haben eine IN-Taste.
// Der Kompressor sitzt vor dem Fader (Fader-Bewegungen ändern die Verdichtung nicht), der Limiter
// dahinter, damit er alles abfängt, was in den Export geht. MONO ist ein reiner Abhörschalter wie
// an der Konsole: Er wird nicht gespeichert und landet nicht im Export.
//
// Reine Logik ohne Web Audio, damit testbar. Audio: audio/masterchain.ts und audio/masterdsp.ts.
import { type FxUnit, normalizeRack } from './fx/registry';

export interface BusComp {
  /** IN-Taste: false = überbrückt (rechnet dann nicht) */
  on: boolean;
  /** Einsatzschwelle in dBFS */
  threshold: number;
  /** Kompressionsverhältnis, eine von BUS_RATIOS */
  ratio: number;
  /** Ansprechzeit in ms, eine von BUS_ATTACKS */
  attack: number;
  /** Rücklaufzeit in s, eine von BUS_RELEASES; 0 = AUTO */
  release: number;
  /** Ausgangsverstärkung in dB */
  makeup: number;
  /** Parallelkompression: Anteil des komprimierten Signals in % (100 = nur komprimiert) */
  mix: number;
  /** Sidechain-Hochpass (BUS_SC_HPF Hz): Bässe pumpen den Kompressor nicht */
  scHpf: boolean;
}

export interface StereoWidth {
  on: boolean;
  /** 0 = mono, 100 = unverändert, 200 = doppelt so breit (Seitensignal × 2) */
  amount: number;
  /** BASS MONO: Seitensignal unterhalb dieser Frequenz (Hz) entfernen, 0 = aus */
  bassMono: number;
}

/** Eingang der Konsole: rechnet immer (keine IN-Taste) */
export interface MasterInput {
  /** dB */
  trim: number;
  phaseL: boolean;
  phaseR: boolean;
}

/** Wirkt ein EQ-Band auf beide Seiten (Mitte + Seite), nur die Mitte oder nur die Seite */
export type EqChannel = 'ms' | 'm' | 's';

export interface MasterEqBand {
  /** dB, ±MASTER_EQ_GAIN in 0.5-dB-Rasten */
  gain: number;
  /** Hz, eine der Rastfrequenzen des Bandes (MASTER_EQ_BANDS[i].freqs) */
  freq: number;
  ch: EqChannel;
}

export interface MasterEq {
  on: boolean;
  /** Hochpass in Hz, 0 = aus */
  hpf: number;
  /** LOW (Kuhschwanz), LO MID, HI MID (Glocken), HIGH (Kuhschwanz) */
  bands: MasterEqBand[];
}

/** Lautheits-Ziel der Anzeige (nur Anzeige, keine Regelung) */
export interface LoudnessTarget {
  id: string;
  label: string;
  lufs: number;
  /** Empfohlene Obergrenze True Peak (dBTP) */
  tp: number;
}

export const LOUDNESS_TARGETS: LoudnessTarget[] = [
  { id: 'stream', label: 'STREAMING', lufs: -14, tp: -1 },
  { id: 'apple', label: 'APPLE MUSIC', lufs: -16, tp: -1 },
  { id: 'club', label: 'CLUB / CD', lufs: -9, tp: -0.3 },
  { id: 'broadcast', label: 'RUNDFUNK', lufs: -23, tp: -1 },
];

/** Gespeicherte Stellung der Konsole für den A/B-Vergleich (ohne Rack und Ziel) */
export interface MasterSnapshot {
  input: MasterInput;
  eq: MasterEq;
  comp: BusComp;
  width: StereoWidth;
  limiter: BusLimiter;
  /** Name des zuletzt geladenen Presets ('' = keins) */
  preset: string;
}

export interface BusLimiter {
  on: boolean;
  /** Eingangsverstärkung in dB: fährt die Summe in den Limiter (lauter) */
  gain: number;
  /** Höchster Ausgangspegel in dBFS; darüber kommt nichts hinaus */
  ceiling: number;
}

export interface MasterBus {
  input: MasterInput;
  eq: MasterEq;
  comp: BusComp;
  /** FX-Rack auf der Summe (hinter dem Bus-Kompressor) */
  fx: FxUnit[];
  width: StereoWidth;
  limiter: BusLimiter;
  /** id aus LOUDNESS_TARGETS */
  target: string;
  /** Name des zuletzt geladenen Presets ('' = keins) */
  preset: string;
  /** A/B: welche Stellung gerade gilt und die andere, gespeicherte (null = noch nie umgeschaltet) */
  ab: { slot: 'a' | 'b'; other: MasterSnapshot | null };
}

// Stufenschalter wie am klassischen Bus-Kompressor britischer Konsolen
export const BUS_RATIOS = [2, 4, 10];
export const BUS_ATTACKS = [0.1, 0.3, 1, 3, 10, 30];
/** 0 = AUTO (programmabhängig) */
export const BUS_RELEASES = [0.1, 0.3, 0.6, 1.2, 0];

export interface Range {
  min: number;
  max: number;
  def: number;
}

/** Sidechain-Hochpass des Bus-Kompressors (Hz) */
export const BUS_SC_HPF = 90;
export const BUS_MIX: Range = { min: 0, max: 100, def: 100 };
export const BUS_THRESHOLD: Range = { min: -30, max: 0, def: -10 };
export const BUS_MAKEUP: Range = { min: 0, max: 15, def: 0 };
export const BUS_KNEE_DB = 4;
export const WIDTH_RANGE: Range = { min: 0, max: 200, def: 100 };
export const TRIM_RANGE: Range = { min: -12, max: 12, def: 0 };
/** BASS MONO: Rastfrequenzen, 0 = aus */
export const BASS_MONO_FREQS = [0, 60, 80, 100, 120, 150, 200, 250, 300];
/** Hochpass des Master-EQs: Rastfrequenzen, 0 = aus */
export const MASTER_HPF_FREQS = [0, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120];
/** Verstärkung der EQ-Bänder (±dB), Rasten zu 0.5 dB */
export const MASTER_EQ_GAIN = 6;
/** Güte der Glocken (breit, wie an Mastering-EQs) */
export const MASTER_EQ_Q = 0.7;

export interface MasterEqBandSpec {
  name: string;
  type: 'lowshelf' | 'peaking' | 'highshelf';
  freqs: number[];
  def: number;
  color: string;
}

export const MASTER_EQ_BANDS: MasterEqBandSpec[] = [
  { name: 'LOW', type: 'lowshelf', freqs: [20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300], def: 60, color: '#b5762f' },
  { name: 'LO MID', type: 'peaking', freqs: [100, 150, 200, 250, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000], def: 300, color: '#5b8a3a' },
  { name: 'HI MID', type: 'peaking', freqs: [800, 1000, 1200, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000], def: 3000, color: '#3b78a8' },
  { name: 'HIGH', type: 'highshelf', freqs: [3000, 4000, 5000, 6000, 8000, 10000, 12000, 14000, 16000, 20000], def: 12000, color: '#a8436f' },
];

export const LIMIT_GAIN: Range = { min: 0, max: 12, def: 0 };
export const LIMIT_CEILING: Range = { min: -6, max: 0, def: -0.3 };
/** Vorausschau des Limiters (s): so früh sieht er eine Spitze kommen */
export const LIMIT_LOOKAHEAD = 0.0015;
/**
 * True-Peak-Erkennung: Der Limiter schätzt die Spitzen zwischen den Samples (4-fach überabgetastet,
 * wie ein True-Peak-Meter nach ITU-R BS.1770). Dafür sieht er diese Zahl Samples zusätzlich voraus.
 */
export const LIMIT_TP_DELAY = 4;
/** Gesamte Laufzeit des Limiters in Samples bei Rate sr */
export function limiterLatency(sr: number): number {
  return Math.max(1, Math.round(LIMIT_LOOKAHEAD * sr)) - 1 + LIMIT_TP_DELAY;
}
/** Rücklaufzeit des Limiters (s) */
export const LIMIT_RELEASE = 0.08;

/** GR-Zeiger: Skala in dB wie am Bus-Kompressor */
export const GR_SCALE = [0, 2, 4, 8, 12, 16, 20];

export function createMaster(): MasterBus {
  return {
    input: { trim: 0, phaseL: false, phaseR: false },
    eq: {
      on: false,
      hpf: 0,
      bands: MASTER_EQ_BANDS.map((b) => ({ gain: 0, freq: b.def, ch: 'ms' as EqChannel })),
    },
    comp: {
      on: false,
      threshold: BUS_THRESHOLD.def,
      ratio: 4,
      attack: 10,
      release: 0,
      makeup: BUS_MAKEUP.def,
      mix: BUS_MIX.def,
      scHpf: false,
    },
    fx: [],
    width: { on: false, amount: WIDTH_RANGE.def, bassMono: 0 },
    limiter: { on: false, gain: LIMIT_GAIN.def, ceiling: LIMIT_CEILING.def },
    target: LOUDNESS_TARGETS[0].id,
    preset: '',
    ab: { slot: 'a', other: null },
  };
}

/** Stellung der Konsole ohne Rack (für A/B) */
export function takeSnapshot(m: MasterBus): MasterSnapshot {
  return JSON.parse(JSON.stringify({ input: m.input, eq: m.eq, comp: m.comp, width: m.width, limiter: m.limiter, preset: m.preset })) as MasterSnapshot;
}

/** A/B umschalten: aktuelle Stellung merken, die andere laden. Beim ersten Mal ist B eine Kopie von A. */
export function switchAb(m: MasterBus, slot: 'a' | 'b'): void {
  if (m.ab.slot === slot) return;
  const cur = takeSnapshot(m);
  const next = m.ab.other ?? cur;
  Object.assign(m, JSON.parse(JSON.stringify(next)));
  m.ab = { slot, other: cur };
}

export function loudnessTarget(id: string): LoudnessTarget {
  return LOUDNESS_TARGETS.find((t) => t.id === id) ?? LOUDNESS_TARGETS[0];
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, r: Range) => Math.min(r.max, Math.max(r.min, v));
const round1 = (v: number) => Math.round(v * 10) / 10;
const half = (v: number) => Math.round(v * 2) / 2;

/** Nächstgelegene Schalterstellung */
export function snap(v: number, options: readonly number[]): number {
  let best = options[0];
  for (const o of options) if (Math.abs(o - v) < Math.abs(best - v)) best = o;
  return best;
}

/** Macht aus gespeicherten Daten (alte Sessions ohne Master-Sektion, Backups) eine gültige Master-Sektion. */
export function normalizeMaster(raw: unknown): MasterBus {
  const m = createMaster();
  const x = (raw ?? {}) as Partial<Record<keyof MasterBus, Record<string, unknown>>>;
  Object.assign(m, normalizeSnapshot(x));
  m.fx = normalizeRack((raw as { fx?: unknown } | null)?.fx);
  m.target = loudnessTarget(String((raw as { target?: unknown } | null)?.target ?? '')).id;
  const ab = (x.ab ?? {}) as { slot?: unknown; other?: unknown };
  m.ab = { slot: ab.slot === 'b' ? 'b' : 'a', other: ab.other && typeof ab.other === 'object' ? normalizeSnapshot(ab.other) : null };
  return m;
}

export function normalizeSnapshot(raw: unknown): MasterSnapshot {
  const m = createMaster();
  const x = (raw ?? {}) as Partial<Record<keyof MasterBus, Record<string, unknown>>>;
  const inp = x.input ?? {};
  m.input.trim = half(clamp(num(inp.trim, 0), TRIM_RANGE));
  m.input.phaseL = inp.phaseL === true;
  m.input.phaseR = inp.phaseR === true;
  const e = x.eq ?? {};
  m.eq.on = e.on === true;
  m.eq.hpf = snap(num(e.hpf, 0), MASTER_HPF_FREQS);
  const bands = Array.isArray(e.bands) ? (e.bands as Record<string, unknown>[]) : [];
  m.eq.bands = MASTER_EQ_BANDS.map((spec, i) => {
    const b = bands[i] ?? {};
    const ch = b.ch === 'm' || b.ch === 's' ? b.ch : 'ms';
    return {
      gain: half(clamp(num(b.gain, 0), { min: -MASTER_EQ_GAIN, max: MASTER_EQ_GAIN, def: 0 })),
      freq: snap(num(b.freq, spec.def), spec.freqs),
      ch,
    };
  });
  const c = x.comp ?? {};
  m.comp.on = c.on === true;
  m.comp.threshold = round1(clamp(num(c.threshold, m.comp.threshold), BUS_THRESHOLD));
  m.comp.ratio = snap(num(c.ratio, m.comp.ratio), BUS_RATIOS);
  m.comp.attack = snap(num(c.attack, m.comp.attack), BUS_ATTACKS);
  m.comp.release = BUS_RELEASES.includes(num(c.release, -1)) ? (c.release as number) : m.comp.release;
  m.comp.makeup = round1(clamp(num(c.makeup, m.comp.makeup), BUS_MAKEUP));
  m.comp.mix = Math.round(clamp(num(c.mix, m.comp.mix), BUS_MIX));
  m.comp.scHpf = c.scHpf === true;
  const w = x.width ?? {};
  m.width.on = w.on === true;
  m.width.amount = Math.round(clamp(num(w.amount, m.width.amount), WIDTH_RANGE));
  m.width.bassMono = snap(num(w.bassMono, 0), BASS_MONO_FREQS);
  const l = x.limiter ?? {};
  m.limiter.on = l.on === true;
  m.limiter.gain = round1(clamp(num(l.gain, m.limiter.gain), LIMIT_GAIN));
  m.limiter.ceiling = round1(clamp(num(l.ceiling, m.limiter.ceiling), LIMIT_CEILING));
  const preset = (raw as { preset?: unknown } | null)?.preset;
  m.preset = typeof preset === 'string' ? preset.slice(0, 40) : '';
  return takeSnapshot(m);
}

// ---------- Kennlinien ----------

/** Statische Kennlinie des Bus-Kompressors (Eingang → Ausgang in dB, ohne Make-up), weiches Knie. */
export function busCurveDb(threshold: number, ratio: number, inDb: number, knee = BUS_KNEE_DB): number {
  const over = inDb - threshold;
  const slope = 1 / ratio - 1;
  if (knee > 0 && Math.abs(over) <= knee / 2) return inDb + (slope * (over + knee / 2) ** 2) / (2 * knee);
  if (over <= 0) return inDb;
  return threshold + over / ratio;
}

/** Pegelreduktion (dB, positiv) bei einem Eingangspegel */
export function busReductionDb(threshold: number, ratio: number, inDb: number): number {
  return inDb - busCurveDb(threshold, ratio, inDb);
}

/**
 * Verstärkungen der Breiten-Matrix (Mitte/Seite): L' = a·L + b·R, R' = a·R + b·L.
 * Mitte bleibt immer gleich laut, nur das Seitensignal wird mit amount/100 skaliert.
 */
export function widthMatrix(amount: number): { a: number; b: number } {
  const w = amount / 100;
  return { a: (1 + w) / 2, b: (1 - w) / 2 };
}

// ---------- Beschriftung ----------

export function formatRatio(r: number): string {
  return `${r}:1`;
}

export function formatAttack(ms: number): string {
  return `${ms} ms`;
}

export function formatRelease(s: number): string {
  return s === 0 ? 'AUTO' : `${s} s`;
}

export function formatDbSigned(db: number): string {
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export function formatHz(f: number): string {
  if (f === 0) return 'AUS';
  return f >= 1000 ? `${(f / 1000).toFixed(f % 1000 ? 1 : 0)} kHz` : `${f} Hz`;
}

export function formatWidth(amount: number): string {
  return amount === 0 ? 'MONO' : `${Math.round(amount)} %`;
}

/** Linearer Knopf 0…1 ↔ Wert */
export function rangeToNorm(r: Range, v: number): number {
  return Math.min(1, Math.max(0, (v - r.min) / (r.max - r.min)));
}

export function rangeFromNorm(r: Range, n: number, digits = 1): number {
  const v = r.min + Math.min(1, Math.max(0, n)) * (r.max - r.min);
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

/** Stufenschalter 0…1 ↔ Index */
export function stepToNorm(i: number, count: number): number {
  return count > 1 ? i / (count - 1) : 0;
}

export function stepFromNorm(n: number, count: number): number {
  return Math.round(Math.min(1, Math.max(0, n)) * (count - 1));
}
