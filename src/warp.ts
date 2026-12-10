// Warp: Clips folgen dem Session-Tempo, ohne dass sich die Tonhöhe ändert (wie in Ableton).
//
// Ein gewarpter Clip merkt sich sein Original (src) und dessen Tempo (bpm). bufferId zeigt auf
// eine gedehnte Fassung für das Session-Tempo `at` (bei gleichem Tempo auf das Original selbst).
// Zeiten im Clip (offset, duration, Fades) sind wie immer Sekunden in diesem Buffer, deshalb
// brauchen Engine, Export, Wellenform und Schnitt nichts vom Warp zu wissen.
// Ändert sich das Session-Tempo, rechnet App.setBpm neue Fassungen und verschiebt gewarpte Clips
// so, dass sie auf demselben Takt bleiben. Ungewarpte Clips (Aufnahmen) bleiben, wo sie sind.
import type { WarpMode } from './audio/stretch';
export type { WarpMode } from './audio/stretch';

export interface ClipWarp {
  /** Original-Audio (bufferId des ungedehnten Imports) */
  src: string;
  /** Tempo des Originals */
  bpm: number;
  mode: WarpMode;
  /** Session-Tempo, für das bufferId gerechnet ist */
  at: number;
}

export const WARP_BPM_MIN = 40;
export const WARP_BPM_MAX = 300;

/** Kürzeste/längste sinnvolle Dehnung; darüber klingt jedes Verfahren nach Artefakt */
export const WARP_FACTOR_MIN = 0.25;
export const WARP_FACTOR_MAX = 4;

export const WARP_MODES: readonly { id: WarpMode; label: string; hint: string }[] = [
  { id: 'beats', label: 'BEATS', hint: 'Drums und Percussion: schneidet an den Anschlägen' },
  { id: 'tones', label: 'TONES', hint: 'Flächen, Bass, Gesang, Melodien' },
];

const round = (n: number) => Math.round(n * 100) / 100;

/** Tempo für die Anzeige: höchstens zwei Nachkommastellen */
export function fmtBpm(bpm: number): string {
  return String(round(bpm));
}

/**
 * Tempo aus dem Dateinamen, z. B. "Ghosthack - Drum Loop 120 BPM", "GHS_Top_Loop_128_Am",
 * "bass 92bpm". Zuerst eine Zahl direkt bei "bpm", sonst die letzte allein stehende Zahl
 * zwischen 60 und 200 (so fallen "808", Jahreszahlen und Nummern wie "01" heraus).
 */
export function bpmFromName(name: string): number | null {
  const explicit = /(\d{2,3}(?:[.,]\d{1,2})?)\s*[-_ ]?\s*bpm/i.exec(name) ?? /bpm\s*[-_ ]?\s*(\d{2,3}(?:[.,]\d{1,2})?)/i.exec(name);
  if (explicit) {
    const v = Number(explicit[1].replace(',', '.'));
    if (v >= WARP_BPM_MIN && v <= WARP_BPM_MAX) return v;
  }
  const tokens = name.split(/[^0-9a-z]+/i).filter((t) => /^\d{2,3}$/.test(t));
  for (let i = tokens.length - 1; i >= 0; i--) {
    const v = Number(tokens[i]);
    if (v >= 60 && v <= 200) return v;
  }
  return null;
}

/**
 * Schätzt das Tempo eines Loops aus seiner Länge: Loops sind fast immer 1, 2, 4, 8 … Takte lang.
 * Von den Kandidaten zwischen 70 und 180 BPM gewinnt der, der dem Session-Tempo am nächsten liegt.
 */
export function bpmFromLength(duration: number, beatsPerBar: number, near: number): { bpm: number; bars: number } | null {
  if (!(duration > 0.2)) return null;
  let best: { bpm: number; bars: number } | null = null;
  let bestD = Infinity;
  for (const bars of [1, 2, 4, 8, 16, 32]) {
    const bpm = (bars * beatsPerBar * 60) / duration;
    if (bpm < 70 || bpm > 180) continue;
    const d = Math.abs(Math.log(bpm / near));
    if (d < bestD) {
      bestD = d;
      best = { bpm: round(bpm), bars };
    }
  }
  return best;
}

/** Drums klingen mit BEATS besser, alles andere mit TONES */
export function guessMode(name: string): WarpMode {
  return /drum|beat|perc|top|groove|break|kick|snare|hat|hh|clap|shaker|tom|cymbal|ride|crash/i.test(name) ? 'beats' : 'tones';
}

/** Länge des gewarpten Clips / Länge im Original */
export function warpFactor(bpm: number, at: number): number {
  return bpm / at;
}

export function warpFactorOk(bpm: number, at: number): boolean {
  const f = warpFactor(bpm, at);
  return f >= WARP_FACTOR_MIN && f <= WARP_FACTOR_MAX;
}

/** Gleiche gedehnte Fassung? (gleiches Original, Modus und Faktor) */
export function sameRender(a: ClipWarp, b: Pick<ClipWarp, 'src' | 'bpm' | 'mode' | 'at'>): boolean {
  return a.src === b.src && a.mode === b.mode && Math.abs(a.bpm / a.at - b.bpm / b.at) < 1e-9;
}

export function normalizeWarp(x: unknown): ClipWarp | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const w = x as Partial<ClipWarp>;
  if (typeof w.src !== 'string' || !w.src) return undefined;
  const ok = (n: unknown): n is number => typeof n === 'number' && n >= WARP_BPM_MIN && n <= WARP_BPM_MAX;
  if (!ok(w.bpm) || !ok(w.at)) return undefined;
  return { src: w.src, bpm: w.bpm, mode: w.mode === 'beats' ? 'beats' : 'tones', at: w.at };
}

/** Clip-Zeiten, die mit dem Buffer mitwachsen */
export interface WarpTimes {
  start: number;
  offset: number;
  duration: number;
  fadeIn?: number;
  fadeOut?: number;
}

/**
 * Skaliert die Zeiten im Clip um k (neue Länge / alte Länge), start nur mit moveStart.
 * bufLen = Länge des neuen Buffers: der Clip wird nicht länger als sein Material.
 */
export function scaleClipTimes(c: WarpTimes, k: number, bufLen: number, moveStart = false): void {
  if (moveStart) c.start *= k;
  c.offset = Math.min(c.offset * k, Math.max(0, bufLen - 0.001));
  c.duration = Math.max(0.001, Math.min(c.duration * k, bufLen - c.offset));
  if (c.fadeIn) c.fadeIn = Math.min(c.fadeIn * k, c.duration);
  if (c.fadeOut) c.fadeOut = Math.min(c.fadeOut * k, c.duration);
}
