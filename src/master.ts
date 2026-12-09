// Master-Sektion: Bus-Kompressor, FX-Rack, Stereo-Breite und Limiter auf der Summe.
//
//   Summe ─ BUS COMP ─ FX-Rack ─ WIDTH ─ Master-Fader ─ LIMIT ─ Meter / Export ─ MONO ─ Lautsprecher
//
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
}

export interface StereoWidth {
  on: boolean;
  /** 0 = mono, 100 = unverändert, 200 = doppelt so breit (Seitensignal × 2) */
  amount: number;
}

export interface BusLimiter {
  on: boolean;
  /** Eingangsverstärkung in dB: fährt die Summe in den Limiter (lauter) */
  gain: number;
  /** Höchster Ausgangspegel in dBFS; darüber kommt nichts hinaus */
  ceiling: number;
}

export interface MasterBus {
  comp: BusComp;
  /** FX-Rack auf der Summe (hinter dem Bus-Kompressor) */
  fx: FxUnit[];
  width: StereoWidth;
  limiter: BusLimiter;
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

export const BUS_THRESHOLD: Range = { min: -30, max: 0, def: -10 };
export const BUS_MAKEUP: Range = { min: 0, max: 15, def: 0 };
export const BUS_KNEE_DB = 4;
export const WIDTH_RANGE: Range = { min: 0, max: 200, def: 100 };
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
    comp: {
      on: false,
      threshold: BUS_THRESHOLD.def,
      ratio: 4,
      attack: 10,
      release: 0,
      makeup: BUS_MAKEUP.def,
    },
    fx: [],
    width: { on: false, amount: WIDTH_RANGE.def },
    limiter: { on: false, gain: LIMIT_GAIN.def, ceiling: LIMIT_CEILING.def },
  };
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, r: Range) => Math.min(r.max, Math.max(r.min, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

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
  const c = x.comp ?? {};
  m.comp.on = c.on === true;
  m.comp.threshold = round1(clamp(num(c.threshold, m.comp.threshold), BUS_THRESHOLD));
  m.comp.ratio = snap(num(c.ratio, m.comp.ratio), BUS_RATIOS);
  m.comp.attack = snap(num(c.attack, m.comp.attack), BUS_ATTACKS);
  m.comp.release = BUS_RELEASES.includes(num(c.release, -1)) ? (c.release as number) : m.comp.release;
  m.comp.makeup = round1(clamp(num(c.makeup, m.comp.makeup), BUS_MAKEUP));
  m.fx = normalizeRack((raw as { fx?: unknown } | null)?.fx);
  const w = x.width ?? {};
  m.width.on = w.on === true;
  m.width.amount = Math.round(clamp(num(w.amount, m.width.amount), WIDTH_RANGE));
  const l = x.limiter ?? {};
  m.limiter.on = l.on === true;
  m.limiter.gain = round1(clamp(num(l.gain, m.limiter.gain), LIMIT_GAIN));
  m.limiter.ceiling = round1(clamp(num(l.ceiling, m.limiter.ceiling), LIMIT_CEILING));
  return m;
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
