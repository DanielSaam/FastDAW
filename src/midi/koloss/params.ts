// KOLOSS: großer eingebauter Synthesizer (Wavetable-Oszillatoren mit Unisono, zwei Filter, drei
// Hüllkurven, drei LFOs, Modulationsmatrix, Arpeggiator, Effekte, vier Makros). Hier stehen die
// Parameter, ihre Bereiche und die Bereinigung gespeicherter Werte; die Klangerzeugung steht in
// engine.ts, die Frontplatte in ui/koloss.ts.

import type { SynthParams } from '../instrument';

export interface KOsc {
  on: boolean;
  /** Index in TABLES (tables.ts) */
  table: number;
  /** Position in der Wavetable 0…1 */
  pos: number;
  oct: number;
  semi: number;
  /** Cent */
  fine: number;
  /** Unisono-Stimmen 1…8 */
  uni: number;
  /** Verstimmung der Unisono-Stimmen 0…1 */
  detune: number;
  /** Stereobreite der Unisono-Stimmen 0…1 */
  spread: number;
  level: number;
  pan: number;
  /** Phase bei jedem Anschlag zufällig (frei laufend) statt fest */
  rnd: boolean;
}

export type SubShape = 'sine' | 'tri' | 'square';
export const SUB_SHAPES: SubShape[] = ['sine', 'tri', 'square'];

export type FilterType = 'lp12' | 'lp24' | 'hp12' | 'bp' | 'notch' | 'dirty';
export const FILTER_TYPES: FilterType[] = ['lp24', 'lp12', 'hp12', 'bp', 'notch', 'dirty'];
export const FILTER_LABEL: Record<FilterType, string> = { lp24: 'LP 24', lp12: 'LP 12', hp12: 'HP 12', bp: 'BP', notch: 'NOTCH', dirty: 'DRECK' };

export interface KFilter {
  on: boolean;
  type: FilterType;
  /** Hz */
  cutoff: number;
  reso: number;
  /** Sättigung vor dem Filter 0…1 */
  drive: number;
  /** Hüllkurve 2 auf die Grenzfrequenz in Oktaven (-8…+8) */
  env: number;
  /** Folgt der Tonhöhe 0…1 */
  key: number;
}

export interface KEnv {
  a: number;
  d: number;
  s: number;
  r: number;
}

export type LfoShape = 'sine' | 'tri' | 'saw' | 'ramp' | 'square' | 'sh' | 'smooth';
export const LFO_SHAPES: LfoShape[] = ['sine', 'tri', 'saw', 'ramp', 'square', 'sh', 'smooth'];
export const LFO_LABEL: Record<LfoShape, string> = { sine: 'SINUS', tri: 'DREIECK', saw: 'SÄGE ↓', ramp: 'SÄGE ↑', square: 'RECHTECK', sh: 'S&H', smooth: 'ZUFALL' };

/** Notenwerte für Tempo-Sync (LFO, Arpeggiator, Delay) in Vierteln */
export const SYNC: { label: string; beats: number }[] = [
  { label: 'FREI', beats: 0 },
  { label: '4/1', beats: 16 },
  { label: '2/1', beats: 8 },
  { label: '1/1', beats: 4 },
  { label: '1/2', beats: 2 },
  { label: '1/2T', beats: 4 / 3 },
  { label: '1/4.', beats: 1.5 },
  { label: '1/4', beats: 1 },
  { label: '1/4T', beats: 2 / 3 },
  { label: '1/8.', beats: 0.75 },
  { label: '1/8', beats: 0.5 },
  { label: '1/8T', beats: 1 / 3 },
  { label: '1/16.', beats: 0.375 },
  { label: '1/16', beats: 0.25 },
  { label: '1/16T', beats: 1 / 6 },
  { label: '1/32', beats: 0.125 },
];
export const SYNC_INDEX = (label: string) => Math.max(0, SYNC.findIndex((s) => s.label === label));

export interface KLfo {
  shape: LfoShape;
  /** Hz (wenn sync = 0) */
  rate: number;
  /** Index in SYNC, 0 = frei in Hz */
  sync: number;
  /** Bei jedem Anschlag neu starten (sonst läuft er frei durch) */
  retrig: boolean;
  /** Einblenden in s */
  fade: number;
}

export const MOD_SOURCES = ['none', 'env2', 'env3', 'lfo1', 'lfo2', 'lfo3', 'vel', 'key', 'rand', 'm1', 'm2', 'm3', 'm4'] as const;
export type ModSource = (typeof MOD_SOURCES)[number];
export const SRC_LABEL: Record<ModSource, string> = { none: '—', env2: 'HÜLLK. 2', env3: 'HÜLLK. 3', lfo1: 'LFO 1', lfo2: 'LFO 2', lfo3: 'LFO 3', vel: 'ANSCHLAG', key: 'TASTE', rand: 'ZUFALL', m1: 'MAKRO 1', m2: 'MAKRO 2', m3: 'MAKRO 3', m4: 'MAKRO 4' };

/** Ziele je Stimme; die mit g_ sind global (Effekte) und folgen nur den Makros */
export const MOD_DESTS = ['none', 'pitch', 'aPos', 'aPitch', 'aLevel', 'aDetune', 'bPos', 'bPitch', 'bLevel', 'bDetune', 'fm', 'sub', 'noise', 'f1Cut', 'f1Reso', 'f1Drive', 'f2Cut', 'f2Reso', 'pan', 'amp', 'lfo1Rate', 'lfo2Rate', 'g_dist', 'g_chorus', 'g_delay', 'g_reverb'] as const;
export type ModDest = (typeof MOD_DESTS)[number];
export const DEST_LABEL: Record<ModDest, string> = {
  none: '—',
  pitch: 'TONHÖHE',
  aPos: 'A POSITION',
  aPitch: 'A TONHÖHE',
  aLevel: 'A PEGEL',
  aDetune: 'A DETUNE',
  bPos: 'B POSITION',
  bPitch: 'B TONHÖHE',
  bLevel: 'B PEGEL',
  bDetune: 'B DETUNE',
  fm: 'FM / RING',
  sub: 'SUB PEGEL',
  noise: 'RAUSCHEN',
  f1Cut: 'F1 CUTOFF',
  f1Reso: 'F1 RESO',
  f1Drive: 'F1 DRIVE',
  f2Cut: 'F2 CUTOFF',
  f2Reso: 'F2 RESO',
  pan: 'PANORAMA',
  amp: 'LAUTSTÄRKE',
  lfo1Rate: 'LFO 1 TEMPO',
  lfo2Rate: 'LFO 2 TEMPO',
  g_dist: 'FX DRIVE',
  g_chorus: 'FX CHORUS',
  g_delay: 'FX DELAY',
  g_reverb: 'FX HALL',
};

export interface KMod {
  src: ModSource;
  dst: ModDest;
  /** -1…1 */
  amt: number;
}
export const MOD_SLOTS = 8;

export type ArpMode = 'up' | 'down' | 'updown' | 'order' | 'random' | 'chord';
export const ARP_MODES: ArpMode[] = ['up', 'down', 'updown', 'order', 'random', 'chord'];
export const ARP_LABEL: Record<ArpMode, string> = { up: 'AUF', down: 'AB', updown: 'AUF/AB', order: 'GESPIELT', random: 'ZUFALL', chord: 'AKKORD' };

export interface KArp {
  on: boolean;
  mode: ArpMode;
  /** Index in SYNC (ohne FREI) */
  rate: number;
  oct: number;
  /** Notenlänge relativ zum Schritt */
  gate: number;
  swing: number;
}

export type FmMode = 'off' | 'fm' | 'ring';
export const FM_MODES: FmMode[] = ['off', 'fm', 'ring'];

export interface KFx {
  dist: { on: boolean; drive: number; tone: number; mix: number };
  chorus: { on: boolean; rate: number; depth: number; mix: number };
  phaser: { on: boolean; rate: number; depth: number; fb: number; mix: number };
  delay: { on: boolean; sync: number; fb: number; tone: number; ping: boolean; mix: number };
  reverb: { on: boolean; size: number; damp: number; mix: number };
}

export interface KolossParams {
  a: KOsc;
  b: KOsc;
  /** B moduliert A: Phasenmodulation oder Ringmodulation */
  fmMode: FmMode;
  fm: number;
  sub: { on: boolean; shape: SubShape; oct: number; level: number };
  noise: { on: boolean; color: number; level: number };
  f1: KFilter;
  f2: KFilter;
  /** Seriell (F1 → F2) oder parallel (Mischung per balance) */
  serial: boolean;
  /** Parallel: 0 = nur F1, 1 = nur F2 */
  balance: number;
  env1: KEnv;
  env2: KEnv;
  env3: KEnv;
  lfo1: KLfo;
  lfo2: KLfo;
  lfo3: KLfo;
  mods: KMod[];
  macros: number[];
  macroNames: string[];
  /** Stimmen gleichzeitig 1…16 */
  poly: number;
  mono: boolean;
  glide: number;
  vel: number;
  arp: KArp;
  fx: KFx;
  /** dB */
  level: number;
}

export const POLY_MAX = 16;
export const UNI_MAX = 8;

const osc = (on: boolean): KOsc => ({ on, table: 0, pos: 0.5, oct: 0, semi: 0, fine: 0, uni: 1, detune: 0.25, spread: 0.6, level: 0.8, pan: 0, rnd: true });
const lfo = (): KLfo => ({ shape: 'sine', rate: 2, sync: 0, retrig: true, fade: 0 });

/** Grundklang: eine Säge durch den Tiefpass, wie ein leeres Patch an einem Hardware-Synth */
export function kolossDefaults(): KolossParams {
  return {
    a: osc(true),
    b: { ...osc(false), table: 0, pos: 0.66 },
    fmMode: 'off',
    fm: 0,
    sub: { on: false, shape: 'sine', oct: -1, level: 0.5 },
    noise: { on: false, color: 0.5, level: 0.2 },
    f1: { on: true, type: 'lp24', cutoff: 6000, reso: 0.1, drive: 0, env: 0, key: 0.5 },
    f2: { on: false, type: 'hp12', cutoff: 120, reso: 0, drive: 0, env: 0, key: 0 },
    serial: true,
    balance: 0.5,
    env1: { a: 0.005, d: 0.3, s: 0.8, r: 0.25 },
    env2: { a: 0.005, d: 0.4, s: 0.3, r: 0.3 },
    env3: { a: 0.5, d: 0.5, s: 0.5, r: 0.5 },
    lfo1: lfo(),
    lfo2: { ...lfo(), rate: 0.3 },
    lfo3: { ...lfo(), rate: 5, shape: 'tri' },
    mods: Array.from({ length: MOD_SLOTS }, () => ({ src: 'none', dst: 'none', amt: 0 })),
    macros: [0, 0, 0, 0],
    macroNames: ['MAKRO 1', 'MAKRO 2', 'MAKRO 3', 'MAKRO 4'],
    poly: 8,
    mono: false,
    glide: 0.06,
    vel: 0.5,
    arp: { on: false, mode: 'up', rate: SYNC_INDEX('1/16'), oct: 1, gate: 0.6, swing: 0 },
    fx: {
      dist: { on: false, drive: 0.3, tone: 0.7, mix: 1 },
      chorus: { on: false, rate: 0.5, depth: 0.5, mix: 0.4 },
      phaser: { on: false, rate: 0.3, depth: 0.6, fb: 0.4, mix: 0.5 },
      delay: { on: false, sync: SYNC_INDEX('1/8.'), fb: 0.35, tone: 0.6, ping: true, mix: 0.25 },
      reverb: { on: false, size: 0.6, damp: 0.4, mix: 0.25 },
    },
    level: 0,
  };
}

/** Bereiche der Zahlenwerte, als Pfad (für Bereinigung, Regler und Tests) */
export const RANGES: Record<string, [number, number]> = {
  'osc.table': [0, 9],
  'osc.pos': [0, 1],
  'osc.oct': [-3, 3],
  'osc.semi': [-12, 12],
  'osc.fine': [-100, 100],
  'osc.uni': [1, UNI_MAX],
  'osc.detune': [0, 1],
  'osc.spread': [0, 1],
  'osc.level': [0, 1],
  'osc.pan': [-1, 1],
  fm: [0, 1],
  'sub.oct': [-2, -1],
  'sub.level': [0, 1],
  'noise.color': [0, 1],
  'noise.level': [0, 1],
  'f.cutoff': [20, 20000],
  'f.reso': [0, 1],
  'f.drive': [0, 1],
  'f.env': [-8, 8],
  'f.key': [0, 1],
  balance: [0, 1],
  'env.a': [0.001, 10],
  'env.d': [0.005, 10],
  'env.s': [0, 1],
  'env.r': [0.005, 12],
  'lfo.rate': [0.02, 30],
  'lfo.sync': [0, SYNC.length - 1],
  'lfo.fade': [0, 8],
  'mod.amt': [-1, 1],
  macro: [0, 1],
  poly: [1, POLY_MAX],
  glide: [0, 2],
  vel: [0, 1],
  'arp.rate': [1, SYNC.length - 1],
  'arp.oct': [1, 4],
  'arp.gate': [0.05, 1],
  'arp.swing': [0, 0.5],
  'fx.drive': [0, 1],
  'fx.tone': [0, 1],
  'fx.mix': [0, 1],
  'fx.rate': [0, 1],
  'fx.depth': [0, 1],
  'fx.fb': [0, 0.95],
  'fx.sync': [1, SYNC.length - 1],
  'fx.size': [0, 1],
  'fx.damp': [0, 1],
  level: [-24, 12],
};

const num = (v: unknown, r: [number, number], def: number, int = false): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return def;
  const x = Math.max(r[0], Math.min(r[1], v));
  return int ? Math.round(x) : x;
};
const bool = (v: unknown, def: boolean) => (typeof v === 'boolean' ? v : def);
const pick = <T extends string>(v: unknown, list: readonly T[], def: T): T => (list.includes(v as T) ? (v as T) : def);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

function normOsc(raw: unknown, d: KOsc): KOsc {
  const o = obj(raw);
  return {
    on: bool(o.on, d.on),
    table: num(o.table, RANGES['osc.table'], d.table, true),
    pos: num(o.pos, RANGES['osc.pos'], d.pos),
    oct: num(o.oct, RANGES['osc.oct'], d.oct, true),
    semi: num(o.semi, RANGES['osc.semi'], d.semi, true),
    fine: num(o.fine, RANGES['osc.fine'], d.fine),
    uni: num(o.uni, RANGES['osc.uni'], d.uni, true),
    detune: num(o.detune, RANGES['osc.detune'], d.detune),
    spread: num(o.spread, RANGES['osc.spread'], d.spread),
    level: num(o.level, RANGES['osc.level'], d.level),
    pan: num(o.pan, RANGES['osc.pan'], d.pan),
    rnd: bool(o.rnd, d.rnd),
  };
}

function normFilter(raw: unknown, d: KFilter): KFilter {
  const f = obj(raw);
  return {
    on: bool(f.on, d.on),
    type: pick(f.type, FILTER_TYPES, d.type),
    cutoff: num(f.cutoff, RANGES['f.cutoff'], d.cutoff),
    reso: num(f.reso, RANGES['f.reso'], d.reso),
    drive: num(f.drive, RANGES['f.drive'], d.drive),
    env: num(f.env, RANGES['f.env'], d.env),
    key: num(f.key, RANGES['f.key'], d.key),
  };
}

function normEnv(raw: unknown, d: KEnv): KEnv {
  const e = obj(raw);
  return { a: num(e.a, RANGES['env.a'], d.a), d: num(e.d, RANGES['env.d'], d.d), s: num(e.s, RANGES['env.s'], d.s), r: num(e.r, RANGES['env.r'], d.r) };
}

function normLfo(raw: unknown, d: KLfo): KLfo {
  const l = obj(raw);
  return { shape: pick(l.shape, LFO_SHAPES, d.shape), rate: num(l.rate, RANGES['lfo.rate'], d.rate), sync: num(l.sync, RANGES['lfo.sync'], d.sync, true), retrig: bool(l.retrig, d.retrig), fade: num(l.fade, RANGES['lfo.fade'], d.fade) };
}

/** Gespeicherte oder unvollständige Werte (Presets sind Teilangaben) zu vollständigen, gültigen Parametern */
export function normalizeKoloss(raw: unknown): KolossParams {
  const d = kolossDefaults();
  const r = obj(raw);
  const sub = obj(r.sub), noise = obj(r.noise), arp = obj(r.arp), fx = obj(r.fx);
  const dist = obj(fx.dist), ch = obj(fx.chorus), ph = obj(fx.phaser), dl = obj(fx.delay), rv = obj(fx.reverb);
  const mods = Array.isArray(r.mods) ? r.mods : [];
  const macros = Array.isArray(r.macros) ? r.macros : [];
  const names = Array.isArray(r.macroNames) ? r.macroNames : [];
  return {
    a: normOsc(r.a, d.a),
    b: normOsc(r.b, d.b),
    fmMode: pick(r.fmMode, FM_MODES, d.fmMode),
    fm: num(r.fm, RANGES.fm, d.fm),
    sub: { on: bool(sub.on, d.sub.on), shape: pick(sub.shape, SUB_SHAPES, d.sub.shape), oct: num(sub.oct, RANGES['sub.oct'], d.sub.oct, true), level: num(sub.level, RANGES['sub.level'], d.sub.level) },
    noise: { on: bool(noise.on, d.noise.on), color: num(noise.color, RANGES['noise.color'], d.noise.color), level: num(noise.level, RANGES['noise.level'], d.noise.level) },
    f1: normFilter(r.f1, d.f1),
    f2: normFilter(r.f2, d.f2),
    serial: bool(r.serial, d.serial),
    balance: num(r.balance, RANGES.balance, d.balance),
    env1: normEnv(r.env1, d.env1),
    env2: normEnv(r.env2, d.env2),
    env3: normEnv(r.env3, d.env3),
    lfo1: normLfo(r.lfo1, d.lfo1),
    lfo2: normLfo(r.lfo2, d.lfo2),
    lfo3: normLfo(r.lfo3, d.lfo3),
    mods: d.mods.map((def, i) => {
      const m = obj(mods[i]);
      return { src: pick(m.src, MOD_SOURCES, def.src), dst: pick(m.dst, MOD_DESTS, def.dst), amt: num(m.amt, RANGES['mod.amt'], def.amt) };
    }),
    macros: d.macros.map((def, i) => num(macros[i], RANGES.macro, def)),
    macroNames: d.macroNames.map((def, i) => (typeof names[i] === 'string' ? (names[i] as string).slice(0, 10) : def)),
    poly: num(r.poly, RANGES.poly, d.poly, true),
    mono: bool(r.mono, d.mono),
    glide: num(r.glide, RANGES.glide, d.glide),
    vel: num(r.vel, RANGES.vel, d.vel),
    arp: { on: bool(arp.on, d.arp.on), mode: pick(arp.mode, ARP_MODES, d.arp.mode), rate: num(arp.rate, RANGES['arp.rate'], d.arp.rate, true), oct: num(arp.oct, RANGES['arp.oct'], d.arp.oct, true), gate: num(arp.gate, RANGES['arp.gate'], d.arp.gate), swing: num(arp.swing, RANGES['arp.swing'], d.arp.swing) },
    fx: {
      dist: { on: bool(dist.on, d.fx.dist.on), drive: num(dist.drive, RANGES['fx.drive'], d.fx.dist.drive), tone: num(dist.tone, RANGES['fx.tone'], d.fx.dist.tone), mix: num(dist.mix, RANGES['fx.mix'], d.fx.dist.mix) },
      chorus: { on: bool(ch.on, d.fx.chorus.on), rate: num(ch.rate, RANGES['fx.rate'], d.fx.chorus.rate), depth: num(ch.depth, RANGES['fx.depth'], d.fx.chorus.depth), mix: num(ch.mix, RANGES['fx.mix'], d.fx.chorus.mix) },
      phaser: { on: bool(ph.on, d.fx.phaser.on), rate: num(ph.rate, RANGES['fx.rate'], d.fx.phaser.rate), depth: num(ph.depth, RANGES['fx.depth'], d.fx.phaser.depth), fb: num(ph.fb, RANGES['fx.fb'], d.fx.phaser.fb), mix: num(ph.mix, RANGES['fx.mix'], d.fx.phaser.mix) },
      delay: { on: bool(dl.on, d.fx.delay.on), sync: num(dl.sync, RANGES['fx.sync'], d.fx.delay.sync, true), fb: num(dl.fb, RANGES['fx.fb'], d.fx.delay.fb), tone: num(dl.tone, RANGES['fx.tone'], d.fx.delay.tone), ping: bool(dl.ping, d.fx.delay.ping), mix: num(dl.mix, RANGES['fx.mix'], d.fx.delay.mix) },
      reverb: { on: bool(rv.on, d.fx.reverb.on), size: num(rv.size, RANGES['fx.size'], d.fx.reverb.size), damp: num(rv.damp, RANGES['fx.damp'], d.fx.reverb.damp), mix: num(rv.mix, RANGES['fx.mix'], d.fx.reverb.mix) },
    },
    level: num(r.level, RANGES.level, d.level),
  };
}

/** Teilangabe tief über einen vollständigen Parametersatz legen (Presets) */
export function deepMerge<T>(base: T, part: unknown): T {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return (part === undefined ? base : (part as T));
  const out = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(part as Record<string, unknown>)) {
    const b = out[k];
    if (Array.isArray(v)) out[k] = v.map((x, i) => (Array.isArray(b) ? deepMerge(b[i], x) : x));
    else out[k] = b && typeof b === 'object' && v && typeof v === 'object' ? deepMerge(b, v) : v;
  }
  return out as T;
}

/** Wavetable-Index, deren Mitte der Wellenform des kleinen Synths am nächsten kommt (ANALOG) */
const SIMPLE_POS: Record<SynthParams['wave1'], number> = { sine: 0, tri: 0.25, saw: 0.5, square: 0.75 };

/**
 * Klang des kleinen Synths (SYNTH) als KOLOSS-Patch: so lassen sich alle alten Presets und eigene
 * Einstellungen in den großen Synth übernehmen.
 */
export function fromSimple(s: SynthParams): KolossParams {
  const k = kolossDefaults();
  k.a = { ...k.a, on: s.mix < 0.99, table: 0, pos: SIMPLE_POS[s.wave1], level: 1 - s.mix, uni: 1 };
  const semi = Math.round(s.semi2);
  k.b = { ...k.b, on: s.mix > 0.01, table: 0, pos: SIMPLE_POS[s.wave2], oct: Math.trunc(semi / 12), semi: semi % 12, fine: s.detune, level: s.mix, uni: 1 };
  k.sub = { on: s.sub > 0, shape: 'sine', oct: -1, level: s.sub };
  k.noise = { on: s.noise > 0, color: 0.7, level: s.noise };
  k.f1 = { on: true, type: 'lp24', cutoff: s.cutoff, reso: s.reso, drive: 0, env: s.envAmt, key: s.keytrack };
  k.env1 = { a: s.attack, d: s.decay, s: s.sustain, r: s.release };
  // Filterhüllkurve des kleinen Synths: sofort oben, fällt in fdecay ab
  k.env2 = { a: Math.min(s.attack, 0.01), d: s.fdecay, s: 0, r: s.fdecay };
  k.glide = s.glide;
  k.mono = s.mono;
  if (s.mono) k.poly = 1;
  k.vel = s.vel;
  k.level = Math.max(-24, Math.min(6, s.level));
  return k;
}
