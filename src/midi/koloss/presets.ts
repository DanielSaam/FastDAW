// Werkspresets des KOLOSS: eigene Klänge mit eigenen Namen, nach Kategorien. Jedes Preset ist eine
// Teilangabe über dem Grundklang (params.ts kolossDefaults). Die vier Makros sind bei allen gleich
// belegt (HELL, HALL, BREITE, DRECK), außer ein Preset legt eigene fest.
// Die Kategorie KLASSIK enthält die Presets des kleinen Synths, umgerechnet mit fromSimple.

import { type Instrument, SYNTH_PRESETS, synthPreset } from '../instrument';
import { type KMod, type KolossParams, MOD_SLOTS, SYNC_INDEX, deepMerge, fromSimple, kolossDefaults, normalizeKoloss } from './params';

export const KOLOSS_CATEGORIES = ['BASS', 'LEAD', 'PAD', 'PLUCK', 'KEYS', 'ARP', 'FLÄCHE & FX', 'KLASSIK'] as const;
export type KolossCategory = (typeof KOLOSS_CATEGORIES)[number];

export interface KolossPreset {
  name: string;
  cat: KolossCategory | 'EIGENE';
  p: KolossParams;
}

type Part = Record<string, unknown>;

// Wavetables (Index in tables.ts)
const ANALOG = 0, OBERTOENE = 1, PULS = 2, VOKAL = 3, ORGEL = 4, GLAS = 5, DIGITAL = 6, SYNCT = 7, FALTUNG = 8, KNICK = 9;
// Positionen in ANALOG
const SIN = 0, TRI = 0.25, SAW = 0.5, SQR = 0.75;

const s = SYNC_INDEX;

/** Matrix-Plätze 0…3 für das Preset, 4…7 sind die Makros */
function mods(...m: [KMod['src'], KMod['dst'], number][]): KMod[] {
  return m.map(([src, dst, amt]) => ({ src, dst, amt }));
}

/**
 * Ausgangspegel je Preset (dB), damit alle etwa gleich laut sind: gemessen mit einem Akkord bzw.
 * einer Basslinie (tests/koloss.test.ts prüft die Lautheit). Bei KLASSIK so laut wie im kleinen Synth.
 */
const LEVEL: Record<string, number> = { 'TIEFGANG': -2.5, 'GUMMIBAND': 5, 'REESE TIEF': -10, 'SÄURE 303': -2.5, 'FM KNURREN': -0.5, 'WOBBEL': -5, 'ZUPFBASS': 10.5, 'DIGITALBASS': 1, 'STRAHL': -6, 'PFEIFE': -3.5, 'QUADRAT SOLO': -3.5, 'SÄGEZAHN SOLO': -3.5, 'SYNC KREISCHER': -4.5, 'GLASLEAD': -2.5, 'VOKAL LEAD': 6.5, 'WOLKENDECKE': -8, 'GLÄSERNE HALLE': -5.5, 'STREICHER': -5, 'ATMENDER CHOR': -2.5, 'ANALOG WÄRME': -10, 'ORGELPFEIFEN': -7.5, 'ZEITLUPE': 1, 'KRISTALL': 3, 'SUPERZUPF': 3.5, 'HOLZKLANG': 9, 'HARFENSTAUB': 3.5, 'PIZZICATO': 5, 'TROPFEN': 0.5, 'E-PIANO': -6, 'GLOCKENSPIEL': -5.5, 'ORGEL 3': -12.5, 'CLAVI': 9.5, 'WEICHES PIANO': -3, 'VIBRAFON': -8.5, 'LAUFBAND': 3.5, 'PERLENKETTE': 1, 'ACHTEL PULS': 1.5, 'AKKORDSTOTTERN': -4.5, 'ZUFALLSGENERATOR': 12, 'STURMFRONT': 8, 'RAUMSCHIFF': -6, 'AUFZUG': -4, 'DRONE TIEF': 3, 'FUNKENFLUG': 12, 'WARM SAW': 1.5, 'SOFT PAD': 1.5, 'PLUCK': 0.5, 'SUB BASS': 0, 'ACID LINE': 6.5, 'KEYS': -1.5, 'BRASS': 2, 'SQUARE LEAD': 1.5, 'GLASS BELL': 0, 'NOISE HIT': 0.5 };

const MACROS: KMod[] = mods(['m1', 'f1Cut', 0.55], ['m2', 'g_reverb', 0.7], ['m3', 'aDetune', 0.6], ['m4', 'f1Drive', 0.85]);

function preset(name: string, cat: KolossCategory, part: Part, own?: { names: string[]; mods: KMod[] }): KolossPreset {
  const base = kolossDefaults();
  const p = deepMerge(base, part) as KolossParams;
  const pm = (part.mods as KMod[] | undefined) ?? [];
  const macro = own?.mods ?? MACROS;
  p.mods = Array.from({ length: MOD_SLOTS }, (_, i) => (i < 4 ? pm[i] : macro[i - 4]) ?? { src: 'none', dst: 'none', amt: 0 });
  p.macroNames = own?.names ?? ['HELL', 'HALL', 'BREITE', 'DRECK'];
  if (LEVEL[name] !== undefined) p.level = LEVEL[name];
  // Der HALL-Makro braucht den Hall im Signalweg (bei Mischung 0 unhörbar)
  if (!own && !p.fx.reverb.on) p.fx.reverb = { ...p.fx.reverb, on: true, mix: 0 };
  return { name, cat, p: normalizeKoloss(p) };
}

const FACTORY: KolossPreset[] = [
  // ---------- BASS ----------
  preset('TIEFGANG', 'BASS', {
    a: { table: ANALOG, pos: SAW, uni: 1 },
    b: { on: true, table: ANALOG, pos: SQR, oct: -1, level: 0.5 },
    sub: { on: true, level: 0.6 },
    f1: { cutoff: 380, reso: 0.25, env: 3.2, key: 0.4 },
    env1: { a: 0.002, d: 0.4, s: 0.85, r: 0.09 },
    env2: { a: 0.001, d: 0.22, s: 0.1, r: 0.1 },
    poly: 1, mono: true, glide: 0.04, vel: 0.4, level: -1,
  }),
  preset('GUMMIBAND', 'BASS', {
    a: { table: KNICK, pos: 0.3 },
    sub: { on: true, shape: 'sine', level: 0.5 },
    f1: { type: 'lp12', cutoff: 260, reso: 0.45, env: 4, key: 0.5 },
    env1: { a: 0.001, d: 0.3, s: 0.6, r: 0.08 },
    env2: { a: 0.001, d: 0.16, s: 0, r: 0.1 },
    mods: mods(['env2', 'aPos', 0.5]),
    poly: 1, mono: true, glide: 0.07, level: 0,
  }),
  preset('REESE TIEF', 'BASS', {
    a: { table: ANALOG, pos: SAW, uni: 2, detune: 0.22, spread: 0.3 },
    b: { on: true, table: ANALOG, pos: SAW, fine: -14, uni: 2, detune: 0.18, spread: 0.3, level: 0.7 },
    sub: { on: true, level: 0.55 },
    f1: { cutoff: 900, reso: 0.15, env: 0.5, key: 0.3 },
    lfo1: { shape: 'sine', rate: 0.25 },
    mods: mods(['lfo1', 'f1Cut', 0.12]),
    env1: { a: 0.004, d: 1, s: 1, r: 0.15 },
    fx: { dist: { on: true, drive: 0.25, tone: 0.55, mix: 0.6 } },
    poly: 1, mono: true, glide: 0.05, level: -3,
  }),
  preset('SÄURE 303', 'BASS', {
    a: { table: ANALOG, pos: SAW },
    f1: { type: 'dirty', cutoff: 320, reso: 0.82, env: 5, key: 0.3, drive: 0.25 },
    env1: { a: 0.002, d: 0.3, s: 0.65, r: 0.05 },
    env2: { a: 0.001, d: 0.2, s: 0, r: 0.08 },
    poly: 1, mono: true, glide: 0.06, vel: 0.8, level: -2,
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.3, mix: 0.12 } },
  }),
  preset('FM KNURREN', 'BASS', {
    a: { table: ANALOG, pos: SIN },
    b: { on: true, table: ANALOG, pos: SIN, oct: 1, level: 0 },
    fmMode: 'fm', fm: 0.55,
    sub: { on: true, level: 0.4 },
    f1: { cutoff: 2500, reso: 0.1, env: 1.5 },
    env1: { a: 0.002, d: 0.5, s: 0.8, r: 0.08 },
    env2: { a: 0.001, d: 0.25, s: 0.2, r: 0.1 },
    env3: { a: 0.001, d: 0.3, s: 0.15, r: 0.1 },
    mods: mods(['env3', 'fm', 0.4]),
    poly: 1, mono: true, glide: 0.03, level: -1,
  }),
  preset('WOBBEL', 'BASS', {
    a: { table: ANALOG, pos: SAW, uni: 3, detune: 0.2 },
    b: { on: true, table: PULS, pos: 0.3, oct: -1, level: 0.6 },
    sub: { on: true, level: 0.5 },
    f1: { type: 'dirty', cutoff: 250, reso: 0.55, env: 0, key: 0.2 },
    lfo1: { shape: 'sine', sync: s('1/8'), retrig: true },
    mods: mods(['lfo1', 'f1Cut', 0.55]),
    env1: { a: 0.003, d: 1, s: 1, r: 0.12 },
    poly: 1, mono: true, glide: 0.05, level: -3,
  }),
  preset('ZUPFBASS', 'BASS', {
    a: { table: ANALOG, pos: 0.62 },
    sub: { on: true, shape: 'tri', level: 0.45 },
    f1: { type: 'lp24', cutoff: 200, reso: 0.2, env: 4.2, key: 0.6 },
    env1: { a: 0.001, d: 0.45, s: 0, r: 0.12 },
    env2: { a: 0.001, d: 0.12, s: 0, r: 0.1 },
    poly: 4, vel: 0.7, level: 1,
  }),
  preset('DIGITALBASS', 'BASS', {
    a: { table: DIGITAL, pos: 0.4 },
    b: { on: true, table: SYNCT, pos: 0.2, oct: -1, level: 0.5 },
    f1: { cutoff: 1200, reso: 0.2, env: 2.5 },
    env2: { a: 0.001, d: 0.3, s: 0.1, r: 0.1 },
    env1: { a: 0.001, d: 0.4, s: 0.8, r: 0.07 },
    mods: mods(['env2', 'bPos', 0.6]),
    poly: 1, mono: true, glide: 0.02, level: -2,
  }),

  // ---------- LEAD ----------
  preset('STRAHL', 'LEAD', {
    a: { table: ANALOG, pos: SAW, uni: 7, detune: 0.35, spread: 0.8 },
    b: { on: true, table: ANALOG, pos: SAW, oct: 1, uni: 3, detune: 0.25, level: 0.35 },
    f1: { cutoff: 5200, reso: 0.12, env: 1.2, key: 0.4 },
    env1: { a: 0.004, d: 0.6, s: 0.85, r: 0.3 },
    env2: { a: 0.002, d: 0.5, s: 0.4, r: 0.3 },
    lfo3: { shape: 'sine', rate: 5.5, fade: 0.6, retrig: true },
    mods: mods(['lfo3', 'pitch', 0.006]),
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.35, mix: 0.2 }, reverb: { on: true, size: 0.55, mix: 0.18 } },
    poly: 6, glide: 0.05, level: -5,
  }),
  preset('PFEIFE', 'LEAD', {
    a: { table: ANALOG, pos: 0.18 },
    noise: { on: true, color: 0.8, level: 0.06 },
    f1: { type: 'lp12', cutoff: 3500, reso: 0 },
    env1: { a: 0.03, d: 0.4, s: 0.9, r: 0.2 },
    lfo3: { shape: 'sine', rate: 5, fade: 0.4 },
    mods: mods(['lfo3', 'pitch', 0.008]),
    fx: { reverb: { on: true, size: 0.5, mix: 0.25 }, delay: { on: true, sync: s('1/4'), fb: 0.3, mix: 0.15 } },
    poly: 1, mono: true, glide: 0.09, level: 0,
  }),
  preset('QUADRAT SOLO', 'LEAD', {
    a: { table: PULS, pos: 0.15 },
    b: { on: true, table: PULS, pos: 0.4, fine: 7, level: 0.6 },
    f1: { cutoff: 2600, reso: 0.3, env: 1.4, key: 0.5 },
    env2: { a: 0.001, d: 0.35, s: 0.3, r: 0.2 },
    lfo1: { shape: 'tri', rate: 0.7 },
    mods: mods(['lfo1', 'aPos', 0.25], ['lfo1', 'bPos', -0.25]),
    fx: { chorus: { on: true, mix: 0.3 }, delay: { on: true, sync: s('1/8'), fb: 0.3, mix: 0.15 } },
    poly: 1, mono: true, glide: 0.08, level: -2,
  }),
  preset('SÄGEZAHN SOLO', 'LEAD', {
    a: { table: ANALOG, pos: SAW, uni: 2, detune: 0.15 },
    b: { on: true, table: ANALOG, pos: SAW, oct: -1, fine: 5, level: 0.5 },
    f1: { type: 'dirty', cutoff: 1800, reso: 0.35, env: 2, key: 0.5, drive: 0.2 },
    env2: { a: 0.001, d: 0.4, s: 0.35, r: 0.2 },
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.3, mix: 0.18 } },
    poly: 1, mono: true, glide: 0.07, level: -3,
  }),
  preset('SYNC KREISCHER', 'LEAD', {
    a: { table: SYNCT, pos: 0.2 },
    b: { on: true, table: ANALOG, pos: SAW, oct: -1, level: 0.4 },
    f1: { cutoff: 7000, reso: 0.1, key: 0.3 },
    env3: { a: 0.001, d: 0.6, s: 0.2, r: 0.3 },
    mods: mods(['env3', 'aPos', 0.6]),
    fx: { dist: { on: true, drive: 0.25, tone: 0.8, mix: 0.5 }, delay: { on: true, sync: s('1/8.'), fb: 0.3, mix: 0.15 } },
    poly: 1, mono: true, glide: 0.05, level: -4,
  }),
  preset('GLASLEAD', 'LEAD', {
    a: { table: GLAS, pos: 0.4, uni: 3, detune: 0.12 },
    b: { on: true, table: ANALOG, pos: TRI, oct: 1, level: 0.35 },
    f1: { cutoff: 8000, reso: 0.05 },
    env1: { a: 0.005, d: 0.8, s: 0.6, r: 0.4 },
    lfo3: { shape: 'sine', rate: 5.2, fade: 0.5 },
    mods: mods(['lfo3', 'pitch', 0.005], ['vel', 'aPos', 0.4]),
    fx: { delay: { on: true, sync: s('1/4.'), fb: 0.4, mix: 0.22 }, reverb: { on: true, size: 0.6, mix: 0.25 } },
    poly: 6, glide: 0.04, level: -3,
  }),
  preset('VOKAL LEAD', 'LEAD', {
    a: { table: VOKAL, pos: 0.1, uni: 2, detune: 0.1 },
    f1: { cutoff: 6000, reso: 0.05 },
    env1: { a: 0.02, d: 0.5, s: 0.9, r: 0.25 },
    lfo1: { shape: 'tri', sync: s('1/2'), retrig: true },
    lfo3: { shape: 'sine', rate: 5.5, fade: 0.5 },
    mods: mods(['lfo1', 'aPos', 0.45], ['lfo3', 'pitch', 0.006]),
    fx: { chorus: { on: true, mix: 0.25 }, reverb: { on: true, size: 0.5, mix: 0.2 } },
    poly: 1, mono: true, glide: 0.1, level: -1,
  }),

  // ---------- PAD ----------
  preset('WOLKENDECKE', 'PAD', {
    a: { table: ANALOG, pos: SAW, uni: 6, detune: 0.3, spread: 0.9 },
    b: { on: true, table: ANALOG, pos: 0.3, oct: 1, uni: 2, detune: 0.2, level: 0.35 },
    f1: { cutoff: 1500, reso: 0.1, env: 1.2, key: 0.3 },
    env1: { a: 0.9, d: 1.5, s: 0.85, r: 1.8 },
    env2: { a: 1.2, d: 2, s: 0.5, r: 2 },
    lfo2: { shape: 'sine', rate: 0.15, retrig: false },
    mods: mods(['lfo2', 'f1Cut', 0.1]),
    fx: { chorus: { on: true, mix: 0.3 }, reverb: { on: true, size: 0.8, damp: 0.5, mix: 0.4 } },
    poly: 8, level: -4,
  }),
  preset('GLÄSERNE HALLE', 'PAD', {
    a: { table: GLAS, pos: 0.2, uni: 4, detune: 0.18 },
    b: { on: true, table: ANALOG, pos: SIN, oct: 1, level: 0.3 },
    f1: { type: 'lp12', cutoff: 5000, reso: 0.1 },
    env1: { a: 0.6, d: 2, s: 0.7, r: 2.5 },
    lfo2: { shape: 'tri', rate: 0.1, retrig: false },
    mods: mods(['lfo2', 'aPos', 0.35]),
    fx: { delay: { on: true, sync: s('1/4.'), fb: 0.45, mix: 0.2 }, reverb: { on: true, size: 0.9, damp: 0.3, mix: 0.45 } },
    poly: 8, level: -3,
  }),
  preset('STREICHER', 'PAD', {
    a: { table: ANALOG, pos: SAW, uni: 5, detune: 0.25, spread: 0.8 },
    b: { on: true, table: PULS, pos: 0.2, uni: 3, detune: 0.2, level: 0.4 },
    f1: { cutoff: 2600, reso: 0.05, key: 0.4 },
    f2: { on: true, type: 'hp12', cutoff: 180 },
    env1: { a: 0.35, d: 1, s: 0.9, r: 0.9 },
    lfo3: { shape: 'sine', rate: 4.8, fade: 0.8, retrig: true },
    mods: mods(['lfo3', 'pitch', 0.003]),
    fx: { chorus: { on: true, depth: 0.6, mix: 0.4 }, reverb: { on: true, size: 0.7, mix: 0.3 } },
    poly: 8, level: -4,
  }),
  preset('ATMENDER CHOR', 'PAD', {
    a: { table: VOKAL, pos: 0.25, uni: 4, detune: 0.2 },
    b: { on: true, table: VOKAL, pos: 0.7, oct: -1, uni: 2, detune: 0.15, level: 0.5 },
    noise: { on: true, color: 0.4, level: 0.05 },
    f1: { cutoff: 4000, reso: 0.05 },
    env1: { a: 0.8, d: 1, s: 0.9, r: 1.6 },
    lfo1: { shape: 'smooth', rate: 0.3, retrig: false },
    lfo2: { shape: 'sine', rate: 0.12, retrig: false },
    mods: mods(['lfo1', 'aPos', 0.25], ['lfo2', 'bPos', 0.3]),
    fx: { chorus: { on: true, mix: 0.3 }, reverb: { on: true, size: 0.85, mix: 0.45 } },
    poly: 8, level: -2,
  }),
  preset('ANALOG WÄRME', 'PAD', {
    a: { table: ANALOG, pos: 0.42, uni: 3, detune: 0.2 },
    b: { on: true, table: ANALOG, pos: 0.6, fine: 8, uni: 2, detune: 0.15, level: 0.7 },
    f1: { cutoff: 900, reso: 0.15, env: 1.5, key: 0.4 },
    env1: { a: 0.4, d: 1.2, s: 0.8, r: 1.2 },
    env2: { a: 0.8, d: 1.5, s: 0.4, r: 1.2 },
    fx: { chorus: { on: true, mix: 0.45 }, reverb: { on: true, size: 0.6, mix: 0.25 } },
    poly: 8, level: -3,
  }),
  preset('ORGELPFEIFEN', 'PAD', {
    a: { table: ORGEL, pos: 0.55, uni: 2, detune: 0.06 },
    f1: { cutoff: 7000, reso: 0 },
    env1: { a: 0.15, d: 1, s: 1, r: 0.8 },
    lfo2: { shape: 'sine', rate: 0.2, retrig: false },
    mods: mods(['lfo2', 'aPos', 0.15]),
    fx: { phaser: { on: true, rate: 0.25, depth: 0.5, fb: 0.3, mix: 0.35 }, reverb: { on: true, size: 0.75, mix: 0.35 } },
    poly: 8, level: -3,
  }),
  preset('ZEITLUPE', 'PAD', {
    a: { table: OBERTOENE, pos: 0.1, uni: 5, detune: 0.2 },
    b: { on: true, table: FALTUNG, pos: 0.1, oct: -1, level: 0.4 },
    f1: { cutoff: 2000, reso: 0.2 },
    env1: { a: 2.5, d: 2, s: 0.9, r: 3 },
    env3: { a: 4, d: 3, s: 1, r: 3 },
    mods: mods(['env3', 'aPos', 0.6], ['env3', 'bPos', 0.4]),
    fx: { delay: { on: true, sync: s('1/2'), fb: 0.5, mix: 0.2 }, reverb: { on: true, size: 0.95, damp: 0.5, mix: 0.5 } },
    poly: 8, level: -3,
  }),

  // ---------- PLUCK ----------
  preset('KRISTALL', 'PLUCK', {
    a: { table: GLAS, pos: 0.5, uni: 3, detune: 0.1 },
    b: { on: true, table: ANALOG, pos: SAW, oct: 1, level: 0.25 },
    f1: { cutoff: 900, reso: 0.15, env: 4.5, key: 0.6 },
    env1: { a: 0.001, d: 0.6, s: 0, r: 0.5 },
    env2: { a: 0.001, d: 0.25, s: 0, r: 0.3 },
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.4, mix: 0.25 }, reverb: { on: true, size: 0.6, mix: 0.25 } },
    poly: 8, vel: 0.6, level: 0,
  }),
  preset('SUPERZUPF', 'PLUCK', {
    a: { table: ANALOG, pos: SAW, uni: 7, detune: 0.3, spread: 0.9 },
    f1: { cutoff: 600, reso: 0.2, env: 5, key: 0.5 },
    env1: { a: 0.001, d: 0.4, s: 0, r: 0.35 },
    env2: { a: 0.001, d: 0.18, s: 0, r: 0.2 },
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.35, mix: 0.2 }, reverb: { on: true, size: 0.55, mix: 0.2 } },
    poly: 8, level: -2,
  }),
  preset('HOLZKLANG', 'PLUCK', {
    a: { table: KNICK, pos: 0.15 },
    b: { on: true, table: ANALOG, pos: SIN, oct: 2, level: 0.2 },
    fmMode: 'fm', fm: 0.3,
    f1: { type: 'bp', cutoff: 1400, reso: 0.3, env: 1.5, key: 0.8 },
    env1: { a: 0.001, d: 0.25, s: 0, r: 0.2 },
    env2: { a: 0.001, d: 0.08, s: 0, r: 0.1 },
    env3: { a: 0.001, d: 0.1, s: 0, r: 0.1 },
    mods: mods(['env3', 'fm', 0.5]),
    fx: { reverb: { on: true, size: 0.4, mix: 0.2 } },
    poly: 8, vel: 0.8, level: 2,
  }),
  preset('HARFENSTAUB', 'PLUCK', {
    a: { table: OBERTOENE, pos: 0.5, uni: 2, detune: 0.1 },
    f1: { cutoff: 1500, reso: 0.1, env: 3, key: 0.7 },
    env1: { a: 0.001, d: 1.4, s: 0, r: 1.2 },
    env2: { a: 0.001, d: 0.5, s: 0, r: 0.6 },
    fx: { chorus: { on: true, mix: 0.25 }, reverb: { on: true, size: 0.75, mix: 0.35 } },
    poly: 10, vel: 0.6, level: -1,
  }),
  preset('PIZZICATO', 'PLUCK', {
    a: { table: ANALOG, pos: 0.4, uni: 3, detune: 0.15 },
    f1: { cutoff: 700, reso: 0.1, env: 3.5, key: 0.6 },
    env1: { a: 0.001, d: 0.22, s: 0, r: 0.2 },
    env2: { a: 0.001, d: 0.1, s: 0, r: 0.12 },
    fx: { reverb: { on: true, size: 0.6, mix: 0.3 } },
    poly: 8, vel: 0.8, level: 0,
  }),
  preset('TROPFEN', 'PLUCK', {
    a: { table: ANALOG, pos: SIN },
    b: { on: true, table: ANALOG, pos: SIN, oct: 1, semi: 7, level: 0 },
    fmMode: 'fm', fm: 0.2,
    env1: { a: 0.001, d: 0.35, s: 0, r: 0.3 },
    env3: { a: 0.001, d: 0.06, s: 0, r: 0.1 },
    mods: mods(['env3', 'fm', 0.6], ['env3', 'pitch', 0.06]),
    f1: { on: false },
    fx: { delay: { on: true, sync: s('1/16'), fb: 0.5, ping: true, mix: 0.3 }, reverb: { on: true, size: 0.6, mix: 0.25 } },
    poly: 8, level: 0,
  }),

  // ---------- KEYS ----------
  preset('E-PIANO', 'KEYS', {
    a: { table: ANALOG, pos: SIN },
    b: { on: true, table: ANALOG, pos: SIN, oct: 2, level: 0 },
    fmMode: 'fm', fm: 0.15,
    f1: { on: false },
    env1: { a: 0.002, d: 2.2, s: 0.1, r: 0.4 },
    env3: { a: 0.001, d: 0.5, s: 0.05, r: 0.4 },
    mods: mods(['env3', 'fm', 0.35], ['vel', 'fm', 0.3]),
    fx: { chorus: { on: true, rate: 0.35, depth: 0.4, mix: 0.3 }, reverb: { on: true, size: 0.5, mix: 0.2 } },
    poly: 10, vel: 0.8, level: 1,
  }),
  preset('GLOCKENSPIEL', 'KEYS', {
    a: { table: ANALOG, pos: SIN },
    b: { on: true, table: ANALOG, pos: SIN, oct: 1, semi: 11, fine: 30, level: 0 },
    fmMode: 'fm', fm: 0.35,
    f1: { on: false },
    env1: { a: 0.001, d: 2.5, s: 0, r: 2 },
    env3: { a: 0.001, d: 1.2, s: 0, r: 1 },
    mods: mods(['env3', 'fm', 0.3]),
    fx: { reverb: { on: true, size: 0.7, mix: 0.3 } },
    poly: 10, vel: 0.7, level: -1,
  }),
  preset('ORGEL 3', 'KEYS', {
    a: { table: ORGEL, pos: 0.8 },
    f1: { cutoff: 9000, reso: 0 },
    env1: { a: 0.003, d: 0.1, s: 1, r: 0.06 },
    lfo3: { shape: 'sine', rate: 6.5, retrig: false },
    mods: mods(['lfo3', 'pan', 0.3], ['lfo3', 'pitch', 0.002]),
    fx: { dist: { on: true, drive: 0.15, tone: 0.6, mix: 0.4 }, reverb: { on: true, size: 0.4, mix: 0.15 } },
    poly: 10, vel: 0, level: -5,
  }),
  preset('CLAVI', 'KEYS', {
    a: { table: PULS, pos: 0.6 },
    f1: { type: 'bp', cutoff: 1800, reso: 0.25, env: 1.5, key: 0.6 },
    env1: { a: 0.001, d: 0.45, s: 0.2, r: 0.08 },
    env2: { a: 0.001, d: 0.15, s: 0, r: 0.1 },
    fx: { phaser: { on: true, rate: 0.4, depth: 0.5, fb: 0.4, mix: 0.3 } },
    poly: 8, vel: 0.9, level: 3,
  }),
  preset('WEICHES PIANO', 'KEYS', {
    a: { table: OBERTOENE, pos: 0.25 },
    b: { on: true, table: ANALOG, pos: TRI, oct: 1, level: 0.2 },
    f1: { cutoff: 1500, reso: 0, env: 2.5, key: 0.7 },
    env1: { a: 0.002, d: 2.5, s: 0.05, r: 0.5 },
    env2: { a: 0.001, d: 0.8, s: 0, r: 0.5 },
    mods: mods(['vel', 'f1Cut', 0.25]),
    fx: { reverb: { on: true, size: 0.55, mix: 0.25 } },
    poly: 12, vel: 0.8, level: 0,
  }),
  preset('VIBRAFON', 'KEYS', {
    a: { table: GLAS, pos: 0 },
    f1: { cutoff: 6000 },
    env1: { a: 0.001, d: 3, s: 0, r: 1.2 },
    lfo3: { shape: 'sine', rate: 5, retrig: false },
    mods: mods(['lfo3', 'amp', 0.25]),
    fx: { reverb: { on: true, size: 0.55, mix: 0.25 } },
    poly: 10, vel: 0.7, level: 0,
  }),

  // ---------- ARP ----------
  preset('LAUFBAND', 'ARP', {
    a: { table: ANALOG, pos: SAW, uni: 3, detune: 0.2 },
    f1: { cutoff: 700, reso: 0.3, env: 3.5, key: 0.5 },
    env1: { a: 0.001, d: 0.25, s: 0.2, r: 0.15 },
    env2: { a: 0.001, d: 0.15, s: 0, r: 0.1 },
    arp: { on: true, mode: 'up', rate: s('1/16'), oct: 2, gate: 0.5 },
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.35, mix: 0.2 }, reverb: { on: true, size: 0.5, mix: 0.18 } },
    poly: 6, level: -2,
  }),
  preset('PERLENKETTE', 'ARP', {
    a: { table: GLAS, pos: 0.6 },
    b: { on: true, table: ANALOG, pos: TRI, oct: 1, level: 0.3 },
    f1: { cutoff: 1500, env: 3, key: 0.6 },
    env1: { a: 0.001, d: 0.4, s: 0, r: 0.3 },
    env2: { a: 0.001, d: 0.2, s: 0, r: 0.2 },
    arp: { on: true, mode: 'updown', rate: s('1/16'), oct: 3, gate: 0.4 },
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.45, ping: true, mix: 0.3 }, reverb: { on: true, size: 0.7, mix: 0.3 } },
    poly: 8, level: -2,
  }),
  preset('ACHTEL PULS', 'ARP', {
    a: { table: PULS, pos: 0.3, uni: 2, detune: 0.1 },
    sub: { on: true, level: 0.3 },
    f1: { cutoff: 1100, reso: 0.25, env: 2.5 },
    env1: { a: 0.001, d: 0.3, s: 0.3, r: 0.1 },
    env2: { a: 0.001, d: 0.15, s: 0, r: 0.1 },
    lfo1: { shape: 'tri', sync: s('2/1'), retrig: false },
    mods: mods(['lfo1', 'f1Cut', 0.3]),
    arp: { on: true, mode: 'order', rate: s('1/8'), oct: 1, gate: 0.7, swing: 0.1 },
    fx: { delay: { on: true, sync: s('1/4.'), fb: 0.3, mix: 0.18 } },
    poly: 6, level: -2,
  }),
  preset('AKKORDSTOTTERN', 'ARP', {
    a: { table: ANALOG, pos: SAW, uni: 5, detune: 0.3 },
    f1: { cutoff: 1800, reso: 0.15, env: 2 },
    env1: { a: 0.001, d: 0.2, s: 0.4, r: 0.12 },
    env2: { a: 0.001, d: 0.12, s: 0, r: 0.1 },
    arp: { on: true, mode: 'chord', rate: s('1/16'), oct: 1, gate: 0.45, swing: 0.15 },
    fx: { chorus: { on: true, mix: 0.25 }, reverb: { on: true, size: 0.5, mix: 0.2 } },
    poly: 12, level: -5,
  }),
  preset('ZUFALLSGENERATOR', 'ARP', {
    a: { table: DIGITAL, pos: 0.2 },
    b: { on: true, table: KNICK, pos: 0.5, oct: 1, level: 0.4 },
    f1: { type: 'bp', cutoff: 1400, reso: 0.35, env: 2, key: 0.5 },
    env1: { a: 0.001, d: 0.25, s: 0, r: 0.15 },
    env2: { a: 0.001, d: 0.15, s: 0, r: 0.1 },
    mods: mods(['rand', 'aPos', 0.7], ['rand', 'f1Cut', 0.25]),
    arp: { on: true, mode: 'random', rate: s('1/16'), oct: 2, gate: 0.5 },
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.4, ping: true, mix: 0.25 }, reverb: { on: true, size: 0.6, mix: 0.22 } },
    poly: 8, level: 0,
  }),

  // ---------- FLÄCHE & FX ----------
  preset('STURMFRONT', 'FLÄCHE & FX', {
    a: { on: false },
    noise: { on: true, color: 0.7, level: 0.8 },
    f1: { type: 'bp', cutoff: 800, reso: 0.5, key: 0 },
    env1: { a: 1.5, d: 2, s: 0.9, r: 2.5 },
    lfo1: { shape: 'smooth', rate: 0.4, retrig: false },
    mods: mods(['lfo1', 'f1Cut', 0.4], ['lfo1', 'pan', 0.6]),
    fx: { reverb: { on: true, size: 0.9, mix: 0.45 } },
    poly: 4, level: -2,
  }),
  preset('RAUMSCHIFF', 'FLÄCHE & FX', {
    a: { table: FALTUNG, pos: 0.4, uni: 4, detune: 0.4 },
    b: { on: true, table: SYNCT, pos: 0.5, oct: -1, level: 0.5 },
    fmMode: 'ring', fm: 0.5,
    f1: { cutoff: 2500, reso: 0.4 },
    env1: { a: 1, d: 2, s: 0.8, r: 3 },
    lfo1: { shape: 'sine', rate: 0.1, retrig: false },
    lfo2: { shape: 'sh', sync: s('1/8'), retrig: false },
    mods: mods(['lfo1', 'aPos', 0.5], ['lfo2', 'f1Cut', 0.3]),
    fx: { phaser: { on: true, rate: 0.2, depth: 0.8, fb: 0.6, mix: 0.4 }, delay: { on: true, sync: s('1/4.'), fb: 0.55, ping: true, mix: 0.3 }, reverb: { on: true, size: 0.95, mix: 0.45 } },
    poly: 6, level: -2,
  }),
  preset('AUFZUG', 'FLÄCHE & FX', {
    a: { table: ANALOG, pos: SAW, uni: 6, detune: 0.35 },
    noise: { on: true, color: 0.9, level: 0.3 },
    f1: { cutoff: 200, reso: 0.4, key: 0 },
    env1: { a: 0.01, d: 1, s: 1, r: 1.5 },
    env3: { a: 6, d: 1, s: 1, r: 1 },
    mods: mods(['env3', 'f1Cut', 1], ['env3', 'pitch', 0.5]),
    fx: { reverb: { on: true, size: 0.8, mix: 0.35 }, delay: { on: true, sync: s('1/8'), fb: 0.4, mix: 0.2 } },
    poly: 4, level: -6,
  }),
  preset('DRONE TIEF', 'FLÄCHE & FX', {
    a: { table: OBERTOENE, pos: 0.7, uni: 4, detune: 0.15 },
    b: { on: true, table: VOKAL, pos: 0.3, oct: -1, uni: 2, detune: 0.1, level: 0.6 },
    sub: { on: true, level: 0.4 },
    f1: { cutoff: 700, reso: 0.3 },
    env1: { a: 2, d: 1, s: 1, r: 4 },
    lfo1: { shape: 'smooth', rate: 0.08, retrig: false },
    lfo2: { shape: 'sine', rate: 0.05, retrig: false },
    mods: mods(['lfo1', 'f1Cut', 0.35], ['lfo2', 'bPos', 0.5]),
    fx: { chorus: { on: true, rate: 0.1, mix: 0.3 }, reverb: { on: true, size: 0.9, mix: 0.4 } },
    poly: 6, level: -3,
  }),
  preset('FUNKENFLUG', 'FLÄCHE & FX', {
    a: { table: GLAS, pos: 0.9, uni: 2, detune: 0.3 },
    f1: { type: 'hp12', cutoff: 1500, reso: 0.3 },
    env1: { a: 0.001, d: 0.15, s: 0, r: 0.15 },
    lfo2: { shape: 'sh', sync: s('1/16'), retrig: false },
    mods: mods(['lfo2', 'pitch', 0.5], ['lfo2', 'pan', 0.8]),
    arp: { on: true, mode: 'random', rate: s('1/32'), oct: 1, gate: 0.6 },
    fx: { delay: { on: true, sync: s('1/8.'), fb: 0.55, ping: true, mix: 0.35 }, reverb: { on: true, size: 0.85, mix: 0.4 } },
    poly: 8, level: -2,
  }),
];

/** Die Presets des kleinen Synths, in den KOLOSS umgerechnet */
const CLASSIC: KolossPreset[] = SYNTH_PRESETS.map((sp) => {
  const p = fromSimple(synthPreset(sp.name));
  const k = preset(sp.name, 'KLASSIK', p as unknown as Part);
  return k;
});

export const KOLOSS_PRESETS: KolossPreset[] = [...FACTORY, ...CLASSIC];

export const KOLOSS_DEFAULT = 'STRAHL';

export function kolossPreset(name: string): KolossParams {
  const f = KOLOSS_PRESETS.find((p) => p.name === name) ?? userPresets().find((p) => p.name === name);
  return structuredClone((f ?? KOLOSS_PRESETS.find((p) => p.name === KOLOSS_DEFAULT)!).p);
}

/** Instrument mit dem KOLOSS und einem Preset (neue Instrument-Spuren) */
export function createKoloss(name = KOLOSS_DEFAULT): Instrument {
  const known = KOLOSS_PRESETS.some((p) => p.name === name) || userPresets().some((p) => p.name === name);
  const preset = known ? name : KOLOSS_DEFAULT;
  return { kind: 'koloss', preset, synth: synthPreset(SYNTH_PRESETS[0].name), sampler: null, koloss: kolossPreset(preset) };
}

// ---------- Eigene Presets (alle Sessions, localStorage) ----------

const USER_KEY = 'fastdaw.kolossPresets';

export function userPresets(): KolossPreset[] {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(USER_KEY);
    const list = raw ? (JSON.parse(raw) as { name: string; p: unknown }[]) : [];
    return list.filter((x) => x && typeof x.name === 'string').map((x) => ({ name: x.name, cat: 'EIGENE' as const, p: normalizeKoloss(x.p) }));
  } catch {
    return [];
  }
}

export function saveUserPreset(name: string, p: KolossParams): void {
  const list = userPresets().filter((x) => x.name !== name);
  list.push({ name, cat: 'EIGENE', p: structuredClone(p) });
  localStorage.setItem(USER_KEY, JSON.stringify(list.map((x) => ({ name: x.name, p: x.p }))));
}

export function deleteUserPreset(name: string): void {
  const list = userPresets().filter((x) => x.name !== name);
  localStorage.setItem(USER_KEY, JSON.stringify(list.map((x) => ({ name: x.name, p: x.p }))));
}
