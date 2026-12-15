// CHORUS ENSEMBLE: Chorus im Stil der alten Eimerketten-Geräte (BBD). Kurze Verzögerungen, deren
// Zeit eine langsame Schwingung moduliert; links und rechts gegenphasig, das macht breit.
//
//   in ─┬─ Stimme 1 L/R ─┐
//       ├─ Stimme 2 L/R ─┼─ AGE (Tiefpass + Sättigung) ─ wet ─┬─ out
//       ├─ Stimme 3 L/R ─┘                                    │
//       └──────────────────────── dry ────────────────────────┘
//
// MODE I: eine Stimme (klassischer Stereo-Chorus), II: zwei Stimmen mit leicht versetzter
// Geschwindigkeit (dichter), ENS: drei Stimmen um je 120° versetzt plus schnelles Flimmern,
// wie ein String-Ensemble. AGE dunkelt das Nutzsignal ab und sättigt es leicht, wie eine
// müde Eimerkette. Stimmen, die der Modus nicht braucht, sind abgesteckt und rechnen nicht.
import type { FxDef, FxProcessor } from './types';
import { unplug } from '../audio/unplug';

export const CHORUS_MODES = ['I', 'II', 'ENS'];
/** Grundverzögerung (s) und maximaler Hub (s) bei DEPTH 100 % */
const BASE_DELAY = 0.0075;
const MAX_DEPTH = 0.0045;
/** Geschwindigkeits-Faktor und Phasenlage (Grad) je Stimme */
const VOICES = [
  { rate: 1, phase: 0 },
  { rate: 1.37, phase: 90 },
  { rate: 1, phase: 120 },
];

/** Welche Stimmen ein Modus nutzt (bei ENS laufen alle drei mit gleichem Tempo, um 120° versetzt) */
export function chorusVoices(mode: number): { rate: number; phase: number }[] {
  const m = Math.round(mode);
  if (m === 0) return [VOICES[0]];
  if (m === 1) return [VOICES[0], VOICES[1]];
  return [0, 120, 240].map((phase) => ({ rate: 1, phase }));
}

/** Tiefpass-Grenzfrequenz der Eimerkette für AGE 0…100 % */
export function chorusAgeHz(age: number): number {
  return 14000 * Math.pow(3800 / 14000, Math.min(1, Math.max(0, age / 100)));
}

let curve: Float32Array<ArrayBuffer> | null = null;

/** Leichte Sättigung der Eimerkette: Steigung 1 bei 0, rundet Pegel um Vollaussteuerung ab */
function bbdCurve(): Float32Array<ArrayBuffer> {
  const c = new Float32Array(1025);
  for (let i = 0; i < c.length; i++) {
    const x = (i / (c.length - 1)) * 2 - 1;
    c[i] = Math.tanh(0.8 * x) / 0.8;
  }
  return c;
}

/** Sinus mit Phasenversatz als PeriodicWave (OscillatorNode kennt keine Startphase) */
function phasedWave(ctx: BaseAudioContext, deg: number): PeriodicWave {
  const a = (deg * Math.PI) / 180;
  return ctx.createPeriodicWave(new Float32Array([0, Math.sin(a)]), new Float32Array([0, Math.cos(a)]), { disableNormalization: true });
}

/** Eine Verzögerungsleitung mit eigener Modulation, auf einen Ausgangskanal gelegt. */
interface Line {
  delay: DelayNode;
  osc: OscillatorNode;
  depth: GainNode;
  /** Wie schnell diese Leitung relativ zu RATE läuft */
  rate: number;
  connected: boolean;
}

class ChorusProcessor implements FxProcessor {
  readonly input: GainNode;
  readonly output: GainNode;
  private mono: GainNode;
  private lines: Line[] = [];
  private shimmer: GainNode;
  private shimmerOsc: OscillatorNode;
  private merger: ChannelMergerNode;
  private lp: BiquadFilterNode;
  private shaper: WaveShaperNode;
  private wet: GainNode;
  private dry: GainNode;
  private voiceGain: GainNode;
  private mode = -1;

  constructor(private ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    // Wie bei den Bodengeräten: ein Eingang (mono summiert), Stereo entsteht erst im Effekt
    this.mono = ctx.createGain();
    this.mono.channelCount = 1;
    this.mono.channelCountMode = 'explicit';
    this.mono.channelInterpretation = 'speakers';
    this.input.connect(this.mono);
    this.merger = ctx.createChannelMerger(2);
    this.voiceGain = ctx.createGain();
    this.lp = ctx.createBiquadFilter();
    this.lp.type = 'lowpass';
    this.lp.Q.value = 0.6;
    this.shaper = ctx.createWaveShaper();
    curve ??= bbdCurve();
    this.shaper.curve = curve;
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.merger.connect(this.voiceGain).connect(this.lp).connect(this.shaper).connect(this.wet).connect(this.output);
    this.input.connect(this.dry).connect(this.output);
    // Schnelles Flimmern (nur ENS), auf alle Leitungen gemeinsam
    this.shimmerOsc = ctx.createOscillator();
    this.shimmerOsc.frequency.value = 6.1;
    this.shimmer = ctx.createGain();
    this.shimmer.gain.value = 0;
    this.shimmerOsc.connect(this.shimmer);
    this.shimmerOsc.start();
    // Höchstens 3 Stimmen × 2 Seiten; rechts jeweils gegenphasig (+180°)
    for (let v = 0; v < 3; v++) {
      for (let side = 0; side < 2; side++) {
        const delay = ctx.createDelay(0.05);
        delay.delayTime.value = BASE_DELAY;
        const osc = ctx.createOscillator();
        const depth = ctx.createGain();
        depth.gain.value = 0;
        osc.connect(depth).connect(delay.delayTime);
        this.shimmer.connect(delay.delayTime);
        osc.start();
        delay.connect(this.merger, 0, side);
        this.lines.push({ delay, osc, depth, rate: 1, connected: false });
      }
    }
  }

  dispose(): void {
    for (const o of [this.shimmerOsc, ...this.lines.map((l) => l.osc)]) {
      o.stop();
      o.disconnect();
    }
    this.input.disconnect();
    this.output.disconnect();
  }

  private setMode(mode: number): void {
    if (mode === this.mode) return;
    this.mode = mode;
    const voices = chorusVoices(mode);
    this.lines.forEach((line, i) => {
      const v = voices[i >> 1];
      const on = !!v;
      if (on) {
        line.rate = v.rate;
        line.osc.setPeriodicWave(phasedWave(this.ctx, v.phase + (i & 1) * 180));
      }
      if (on !== line.connected) {
        if (on) this.mono.connect(line.delay);
        else unplug(this.mono, line.delay, 'Chorus');
        line.connected = on;
      }
    });
    // Mehr Stimmen = lauter: auf gleiche Lautheit bringen
    this.voiceGain.gain.value = 1 / Math.sqrt(voices.length);
  }

  apply(p: Record<string, number>, smooth: boolean): void {
    const now = this.ctx.currentTime;
    const set = (a: AudioParam, v: number) => (smooth ? a.setTargetAtTime(v, now, 0.03) : (a.value = v));
    const mode = Math.round(p.mode);
    this.setMode(mode);
    const depth = (p.depth / 100) * MAX_DEPTH;
    for (const line of this.lines) {
      set(line.osc.frequency, p.rate * line.rate);
      set(line.depth.gain, line.connected ? depth : 0);
      set(line.delay.delayTime, BASE_DELAY + (mode === 2 ? 0.0025 : 0));
    }
    set(this.shimmer.gain, mode === 2 ? 0.00018 * (0.4 + p.depth / 100) : 0);
    set(this.lp.frequency, Math.min(chorusAgeHz(p.age), this.ctx.sampleRate * 0.45));
    const mix = p.mix / 100;
    set(this.wet.gain, Math.sin((mix * Math.PI) / 2));
    set(this.dry.gain, Math.cos((mix * Math.PI) / 2));
  }
}

export const CHORUS: FxDef = {
  type: 'chorus',
  name: 'CHORUS ENSEMBLE',
  short: 'CHORUS',
  description: 'Eimerketten-Chorus: breit und schwebend, bis zum dichten String-Ensemble',
  category: 'space',
  plate: '#e4dcc6',
  ink: '#3a2a1c',
  deco: 'lfo',
  skin: 'chorus',
  params: [
    { id: 'rate', label: 'RATE', min: 0.1, max: 8, def: 0.6, log: true, step: 0.01, unit: 'Hz', color: '#d0612a' },
    { id: 'depth', label: 'DEPTH', min: 0, max: 100, def: 55, step: 1, unit: '%', color: '#d0612a' },
    { id: 'age', label: 'AGE', min: 0, max: 100, def: 40, step: 1, unit: '%', color: '#3a2a1c' },
    { id: 'mix', label: 'MIX', min: 0, max: 100, def: 50, step: 1, unit: '%', color: '#3a2a1c', ends: ['DRY', 'WET'] },
    { id: 'mode', label: 'MODE', min: 0, max: 2, def: 0, options: CHORUS_MODES },
  ],
  create: (ctx) => new ChorusProcessor(ctx),
};
