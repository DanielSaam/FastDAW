// Instrument einer Instrument-Spur: eingebauter Synthesizer oder Sampler (die Noten der MIDI-Clips
// werden damit zu Audio gerechnet, siehe midi/synth.ts und midi/renderer.ts) oder ein VST3/CLAP-
// Instrument, das in der Desktop-App die native Engine spielt.

import type { PluginRef } from '../fx/types';
import { type KolossParams, normalizeKoloss } from './koloss/params';

export type Wave = 'saw' | 'square' | 'tri' | 'sine';
export const WAVES: Wave[] = ['saw', 'square', 'tri', 'sine'];
export const WAVE_LABEL: Record<Wave, string> = { saw: 'SAW', square: 'SQR', tri: 'TRI', sine: 'SIN' };

export interface SynthParams {
  wave1: Wave;
  wave2: Wave;
  /** Oszillator 2: Halbtöne gegen Oszillator 1 (-24…+24) */
  semi2: number;
  /** Oszillator 2: Verstimmung in Cent (0…50) */
  detune: number;
  /** Anteil von Oszillator 2 (0…1) */
  mix: number;
  /** Sub-Oszillator eine Oktave tiefer (0…1) */
  sub: number;
  /** Rauschen (0…1) */
  noise: number;
  /** Filter-Grenzfrequenz in Hz (40…18000) */
  cutoff: number;
  /** Resonanz (0…1) */
  reso: number;
  /** Filterhüllkurve: Umfang in Oktaven (0…8) */
  envAmt: number;
  /** Filterhüllkurve: Abklingzeit in s */
  fdecay: number;
  /** Filter folgt der Tonhöhe (0…1) */
  keytrack: number;
  attack: number;
  decay: number;
  /** Haltepegel 0…1 */
  sustain: number;
  release: number;
  /** Glide/Portamento in s (Mono-Legato und Slide-Noten ohne eigene Länge) */
  glide: number;
  /** Mono: überlappende Noten gleiten (Legato), statt neu anzuschlagen */
  mono: boolean;
  /** Anschlagdynamik 0…1 (0 = alle gleich laut) */
  vel: number;
  /** Ausgangspegel in dB (-24…+6) */
  level: number;
}

export interface SamplerParams {
  /** Aufnahme der Session (IndexedDB), aus der das Sample stammt */
  bufferId: string;
  /** Ausschnitt in s */
  offset: number;
  duration: number;
  name: string;
  /** Grundton: auf dieser Taste klingt das Sample unverändert */
  root: number;
  attack: number;
  release: number;
  /** One-Shot: spielt immer ganz aus (Drums), sonst endet es mit der Note */
  oneShot: boolean;
  level: number;
}

/** koloss/synth/sampler: eingebaut (überall); plugin: VST3/CLAP-Instrument (nur Desktop-App) */
export type InstrumentKind = 'koloss' | 'synth' | 'sampler' | 'plugin';

export interface Instrument {
  kind: InstrumentKind;
  /** Name des zuletzt geladenen Presets (nur Anzeige) */
  preset: string;
  synth: SynthParams;
  sampler: SamplerParams | null;
  /** VST3/CLAP-Instrument samt Zustand (kind 'plugin'); bleibt gespeichert, auch wenn man umschaltet */
  plugin?: PluginRef | null;
  /** Großer Synth (kind 'koloss'); bleibt gespeichert, auch wenn man umschaltet */
  koloss?: KolossParams;
}

/** Spielt den großen Synth KOLOSS */
export function isKoloss(i: Instrument | null | undefined): i is Instrument & { koloss: KolossParams } {
  return !!i && i.kind === 'koloss' && !!i.koloss;
}

/** Spielt ein VST3/CLAP-Instrument (klingt nur in der Desktop-App) */
export function isPluginInstrument(i: Instrument | null | undefined): i is Instrument & { plugin: PluginRef } {
  return !!i && i.kind === 'plugin' && !!i.plugin;
}

const BASE: SynthParams = {
  wave1: 'saw',
  wave2: 'saw',
  semi2: 0,
  detune: 8,
  mix: 0.5,
  sub: 0,
  noise: 0,
  cutoff: 4000,
  reso: 0.15,
  envAmt: 2,
  fdecay: 0.4,
  keytrack: 0.5,
  attack: 0.005,
  decay: 0.3,
  sustain: 0.7,
  release: 0.25,
  glide: 0.08,
  mono: false,
  vel: 0.6,
  level: 0,
};

/** Werkspresets (eigene Klangnamen) */
export const SYNTH_PRESETS: { name: string; p: Partial<SynthParams> }[] = [
  { name: 'WARM SAW', p: {} },
  { name: 'SOFT PAD', p: { wave1: 'saw', wave2: 'tri', detune: 14, cutoff: 1800, reso: 0.1, envAmt: 1, fdecay: 1.5, attack: 0.6, decay: 1, sustain: 0.8, release: 1.4 } },
  { name: 'PLUCK', p: { wave1: 'square', wave2: 'saw', semi2: 12, detune: 4, mix: 0.3, cutoff: 600, reso: 0.25, envAmt: 5, fdecay: 0.18, attack: 0.002, decay: 0.35, sustain: 0, release: 0.3 } },
  { name: 'SUB BASS', p: { wave1: 'sine', wave2: 'tri', semi2: 0, detune: 0, mix: 0.25, sub: 0.6, cutoff: 900, reso: 0, envAmt: 0.5, attack: 0.004, decay: 0.2, sustain: 0.9, release: 0.08, mono: true, glide: 0.05, vel: 0.3 } },
  { name: 'ACID LINE', p: { wave1: 'saw', wave2: 'square', mix: 0, cutoff: 350, reso: 0.82, envAmt: 5.5, fdecay: 0.22, keytrack: 0.3, attack: 0.002, decay: 0.25, sustain: 0.6, release: 0.06, mono: true, glide: 0.06, vel: 0.8 } },
  { name: 'KEYS', p: { wave1: 'tri', wave2: 'sine', semi2: 12, detune: 2, mix: 0.35, cutoff: 3200, reso: 0, envAmt: 1.5, fdecay: 0.5, attack: 0.003, decay: 1.2, sustain: 0.25, release: 0.4, vel: 0.8 } },
  { name: 'BRASS', p: { wave1: 'saw', wave2: 'saw', detune: 10, cutoff: 700, reso: 0.12, envAmt: 3, fdecay: 0.35, attack: 0.05, decay: 0.4, sustain: 0.75, release: 0.2 } },
  { name: 'SQUARE LEAD', p: { wave1: 'square', wave2: 'square', semi2: -12, detune: 6, mix: 0.35, cutoff: 2600, reso: 0.3, envAmt: 1.5, attack: 0.004, sustain: 0.85, mono: true, glide: 0.09 } },
  { name: 'GLASS BELL', p: { wave1: 'sine', wave2: 'sine', semi2: 19, detune: 3, mix: 0.4, cutoff: 9000, reso: 0, envAmt: 0, attack: 0.001, decay: 1.8, sustain: 0, release: 1.5, vel: 0.7 } },
  { name: 'NOISE HIT', p: { wave1: 'sine', wave2: 'tri', mix: 0, noise: 0.7, sub: 0.4, cutoff: 5000, reso: 0.2, envAmt: 2, fdecay: 0.08, attack: 0.001, decay: 0.12, sustain: 0, release: 0.1 } },
];

export function synthPreset(name: string): SynthParams {
  return { ...BASE, ...(SYNTH_PRESETS.find((p) => p.name === name)?.p ?? {}) };
}

export function createInstrument(preset = SYNTH_PRESETS[0].name): Instrument {
  return { kind: 'synth', preset, synth: synthPreset(preset), sampler: null };
}

const clamp = (v: unknown, lo: number, hi: number, def: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def);

/** Bereiche der Synth-Regler (normalize und UI) */
export const SYNTH_RANGES: Record<Exclude<keyof SynthParams, 'wave1' | 'wave2' | 'mono'>, [number, number]> = {
  semi2: [-24, 24],
  detune: [0, 50],
  mix: [0, 1],
  sub: [0, 1],
  noise: [0, 1],
  cutoff: [40, 18000],
  reso: [0, 0.95],
  envAmt: [0, 8],
  fdecay: [0.01, 4],
  keytrack: [0, 1],
  attack: [0.001, 4],
  decay: [0.01, 6],
  sustain: [0, 1],
  release: [0.005, 6],
  glide: [0, 1],
  vel: [0, 1],
  level: [-24, 6],
};

export function normalizeInstrument(raw: unknown): Instrument | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const i = raw as Partial<Instrument>;
  const s = (i.synth ?? {}) as Partial<SynthParams>;
  const synth = { ...BASE } as SynthParams;
  for (const [k, [lo, hi]] of Object.entries(SYNTH_RANGES)) (synth as unknown as Record<string, number>)[k] = clamp((s as Record<string, unknown>)[k], lo, hi, (BASE as unknown as Record<string, number>)[k]);
  synth.semi2 = Math.round(synth.semi2);
  synth.wave1 = WAVES.includes(s.wave1 as Wave) ? (s.wave1 as Wave) : BASE.wave1;
  synth.wave2 = WAVES.includes(s.wave2 as Wave) ? (s.wave2 as Wave) : BASE.wave2;
  synth.mono = s.mono === true;
  let sampler: SamplerParams | null = null;
  const sm = i.sampler as Partial<SamplerParams> | null | undefined;
  if (sm && typeof sm.bufferId === 'string') {
    sampler = {
      bufferId: sm.bufferId,
      offset: clamp(sm.offset, 0, 1e6, 0),
      duration: clamp(sm.duration, 0.001, 600, 1),
      name: typeof sm.name === 'string' ? sm.name : 'Sample',
      root: Math.round(clamp(sm.root, 0, 127, 60)),
      attack: clamp(sm.attack, 0.001, 4, 0.002),
      release: clamp(sm.release, 0.005, 6, 0.15),
      oneShot: sm.oneShot === true,
      level: clamp(sm.level, -24, 6, 0),
    };
  }
  const pr = i.plugin as Partial<PluginRef> | null | undefined;
  const plugin: PluginRef | null =
    pr && (pr.format === 'vst3' || pr.format === 'clap') && typeof pr.path === 'string' && typeof pr.id === 'string'
      ? { format: pr.format, path: pr.path, id: pr.id, name: typeof pr.name === 'string' ? pr.name : 'Plugin', vendor: typeof pr.vendor === 'string' ? pr.vendor : '', ...(typeof pr.state === 'string' ? { state: pr.state } : {}) }
      : null;
  const koloss = i.koloss || i.kind === 'koloss' ? normalizeKoloss(i.koloss) : undefined;
  const kind: InstrumentKind = i.kind === 'plugin' && plugin ? 'plugin' : i.kind === 'sampler' && sampler ? 'sampler' : i.kind === 'koloss' ? 'koloss' : 'synth';
  return { kind, preset: typeof i.preset === 'string' ? i.preset : '', synth, sampler, ...(plugin ? { plugin } : {}), ...(koloss ? { koloss } : {}) };
}
