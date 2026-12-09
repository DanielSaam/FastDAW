// TAPE: Bandmaschine als Insert. Sättigung, Kopfresonanz ("head bump") im Bass und der
// Höhenverlust des Bandes, beides abhängig von der Bandgeschwindigkeit.
//
//   in ─ INPUT ─ Head Bump ─ Sättigung (4x Oversampling) ─ Höhenverlust ─ DC-Filter ─ OUTPUT ─ out
//
// Der Pegelausgleich ist automatisch: leise Signale kommen gleich laut heraus, laute werden
// weich verdichtet. INPUT bestimmt also, wie hart das Band gefahren wird, nicht die Lautstärke.
import type { FxDef, FxProcessor } from './types';
import { HEADROOM, dbToLin, makeCurve, shaperLatencyFrames, tapeShape } from './shaper';

export interface TapeSpeed {
  label: string;
  /** Kopfresonanz: Mittenfrequenz (Hz) und Anhebung (dB) */
  bumpHz: number;
  bumpDb: number;
  /** Höhenverlust: Eckfrequenz des Tiefpasses (Hz) */
  hfHz: number;
}

/** 7,5 / 15 / 30 ips wie an einer Studio-Bandmaschine. Langsamer = mehr Bauch, weniger Höhen. */
export const TAPE_SPEEDS: TapeSpeed[] = [
  { label: '7.5', bumpHz: 40, bumpDb: 3.5, hfHz: 9000 },
  { label: '15', bumpHz: 60, bumpDb: 2.5, hfHz: 15000 },
  { label: '30', bumpHz: 100, bumpDb: 1.5, hfHz: 20000 },
];

let curve: Float32Array<ArrayBuffer> | null = null;

class TapeProcessor implements FxProcessor {
  readonly input: GainNode;
  readonly output: GainNode;
  private bump: BiquadFilterNode;
  private shaper: WaveShaperNode;
  private hf: BiquadFilterNode;
  private dc: BiquadFilterNode;

  constructor(private ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.bump = ctx.createBiquadFilter();
    this.bump.type = 'peaking';
    this.bump.Q.value = 1.2;
    this.shaper = ctx.createWaveShaper();
    curve ??= makeCurve((u) => tapeShape(u));
    this.shaper.curve = curve;
    this.shaper.oversample = '4x';
    this.hf = ctx.createBiquadFilter();
    this.hf.type = 'lowpass';
    this.hf.Q.value = 0.6;
    this.dc = ctx.createBiquadFilter();
    this.dc.type = 'highpass';
    this.dc.frequency.value = 12;
    this.dc.Q.value = 0.5;
    this.output = ctx.createGain();
    this.input.connect(this.bump).connect(this.shaper).connect(this.hf).connect(this.dc).connect(this.output);
  }

  apply(p: Record<string, number>, smooth: boolean): void {
    const speed = TAPE_SPEEDS[Math.round(p.speed)] ?? TAPE_SPEEDS[1];
    const nyquist = this.ctx.sampleRate / 2;
    const now = this.ctx.currentTime;
    const set = (a: AudioParam, v: number) => (smooth ? a.setTargetAtTime(v, now, 0.02) : (a.value = v));
    set(this.input.gain, dbToLin(p.drive) / HEADROOM);
    set(this.bump.frequency, speed.bumpHz);
    set(this.bump.gain, speed.bumpDb);
    set(this.hf.frequency, Math.min(speed.hfHz, nyquist * 0.9));
    // Automatischer Ausgleich: die Anhebung durch INPUT wird hinter dem Band wieder abgezogen
    set(this.output.gain, dbToLin(p.output - p.drive));
  }
}

export const TAPE: FxDef = {
  type: 'tape',
  name: 'TAPE 24',
  short: 'TAPE',
  description: 'Bandmaschine: weiche Sättigung, Bass-Bauch und runde Höhen',
  category: 'color',
  plate: '#c9c2ad',
  ink: '#2b2a26',
  deco: 'reels',
  params: [
    { id: 'drive', label: 'INPUT', min: 0, max: 24, def: 6, step: 0.1, unit: 'dB', color: '#c8302a' },
    { id: 'output', label: 'OUTPUT', min: -12, max: 12, def: 0, step: 0.1, unit: 'dB', color: '#2b2d31', ends: ['-', '+'] },
    { id: 'speed', label: 'IPS', min: 0, max: 2, def: 1, options: TAPE_SPEEDS.map((s) => s.label) },
  ],
  latency: () => shaperLatencyFrames(),
  create: (ctx) => new TapeProcessor(ctx),
};
