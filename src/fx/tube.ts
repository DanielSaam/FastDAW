// TUBE: Röhren-Sättigung mit Klangblende und Mischregler (Parallel-Sättigung).
//
//   in ─┬─ DRIVE ─ Röhre (4x Oversampling) ─ TONE ─ DC-Filter ─ wet ─┬─ OUTPUT ─ out
//       └──────────────── Laufzeitausgleich ─ dry ───────────────────┘
//
// Das Oversampling verzögert den wet-Weg (in Chrome 192 Samples, 4 ms bei 48 kHz). Der dry-Weg
// wartet genauso lange, sonst entstünde bei MIX unter 100 % ein Kammfilter.
//
// Die asymmetrische Kennlinie erzeugt vor allem geradzahlige Obertöne (warm statt kratzig).
// Wie beim Band gleicht der Ausgang die DRIVE-Anhebung aus.
import type { FxDef, FxProcessor } from './types';
import { HEADROOM, dbToLin, makeCurve, shaperLatencyFrames, tubeShape } from './shaper';

let curve: Float32Array<ArrayBuffer> | null = null;

class TubeProcessor implements FxProcessor {
  readonly input: GainNode;
  readonly output: GainNode;
  private drive: GainNode;
  private shaper: WaveShaperNode;
  private tone: BiquadFilterNode;
  private dc: BiquadFilterNode;
  private wet: GainNode;
  private dry: GainNode;
  private align: DelayNode;

  constructor(private ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.drive = ctx.createGain();
    this.shaper = ctx.createWaveShaper();
    curve ??= makeCurve(tubeShape);
    this.shaper.curve = curve;
    this.shaper.oversample = '4x';
    this.tone = ctx.createBiquadFilter();
    this.tone.type = 'lowpass';
    this.tone.Q.value = 0.5;
    this.dc = ctx.createBiquadFilter();
    this.dc.type = 'highpass';
    this.dc.frequency.value = 15;
    this.dc.Q.value = 0.5;
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.output = ctx.createGain();
    this.input.connect(this.drive).connect(this.shaper).connect(this.tone).connect(this.dc).connect(this.wet).connect(this.output);
    this.align = ctx.createDelay(0.05);
    this.align.delayTime.value = shaperLatencyFrames() / ctx.sampleRate;
    this.input.connect(this.align).connect(this.dry).connect(this.output);
  }

  apply(p: Record<string, number>, smooth: boolean): void {
    const now = this.ctx.currentTime;
    const set = (a: AudioParam, v: number) => (smooth ? a.setTargetAtTime(v, now, 0.02) : (a.value = v));
    const mix = p.mix / 100;
    set(this.drive.gain, dbToLin(p.drive) / HEADROOM);
    set(this.tone.frequency, Math.min(p.tone, (this.ctx.sampleRate / 2) * 0.9));
    set(this.wet.gain, mix * dbToLin(-p.drive));
    set(this.dry.gain, 1 - mix);
    set(this.output.gain, dbToLin(p.output));
  }
}

export const TUBE: FxDef = {
  type: 'tube',
  name: 'TUBE DRIVE',
  short: 'TUBE',
  description: 'Röhren-Sättigung: warme Obertöne, mit Mischregler für Parallel-Betrieb',
  category: 'color',
  plate: '#3a2f28',
  ink: '#f0c987',
  params: [
    { id: 'drive', label: 'DRIVE', min: 0, max: 30, def: 9, step: 0.1, unit: 'dB', color: '#c8302a' },
    { id: 'tone', label: 'TONE', min: 2000, max: 20000, def: 20000, log: true, step: 10, unit: 'Hz', color: '#d9d9d4', ends: ['DARK', ''] },
    { id: 'mix', label: 'MIX', min: 0, max: 100, def: 100, step: 1, unit: '%', color: '#45484d', ends: ['DRY', 'WET'] },
    { id: 'output', label: 'OUTPUT', min: -12, max: 12, def: 0, step: 0.1, unit: 'dB', color: '#2b2d31', ends: ['-', '+'] },
  ],
  latency: () => shaperLatencyFrames(),
  create: (ctx) => new TubeProcessor(ctx),
};
