// Kanal-Kompressor als Web-Audio-Kette. Läuft live in der Engine und offline beim WAV-Export.
//
//   input ─┬─ DynamicsCompressor ─ Make-up ─ wet ─┬─ output
//          └──────────────── dry ────────────────┘
//
// DYN IN blendet zwischen wet und dry über (klickfrei).
import { type ChannelComp, compNodeSettings } from '../comp';
import type { EqChain } from './eqchain';

export class CompChain {
  readonly input: GainNode;
  readonly output: GainNode;
  readonly node: DynamicsCompressorNode;
  private makeup: GainNode;
  private wet: GainNode;
  private dry: GainNode;
  private key = '';
  private on = false;

  constructor(private ctx: BaseAudioContext, c: ChannelComp) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.node = ctx.createDynamicsCompressor();
    this.makeup = ctx.createGain();
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.input.connect(this.node).connect(this.makeup).connect(this.wet).connect(this.output);
    this.input.connect(this.dry).connect(this.output);
    this.apply(c, false);
  }

  apply(c: ChannelComp, smooth = true): void {
    const key = JSON.stringify(c);
    if (key === this.key) return;
    this.key = key;
    this.on = c.on;
    const s = compNodeSettings(c);
    const now = this.ctx.currentTime;
    const set = (p: AudioParam, v: number) => {
      if (smooth) p.setTargetAtTime(v, now, 0.015);
      else p.value = v;
    };
    set(this.node.threshold, s.threshold);
    set(this.node.knee, s.knee);
    set(this.node.ratio, s.ratio);
    // Zeiten springen direkt, eine Rampe auf der Zeitkonstante bringt nichts
    this.node.attack.value = s.attack;
    this.node.release.value = s.release;
    set(this.makeup.gain, s.makeupGain);
    set(this.wet.gain, c.on ? 1 : 0);
    set(this.dry.gain, c.on ? 0 : 1);
  }

  /** Aktuelle Pegelreduktion in dB (positiv), 0 wenn überbrückt. */
  get reduction(): number {
    return this.on ? Math.max(0, -this.node.reduction) : 0;
  }
}

/**
 * Verdrahtet Kanaleingang, EQ und Kompressor in der gewählten Reihenfolge und führt das
 * Ergebnis auf dest. Vorherige Verbindungen der beteiligten Ausgänge werden gelöst.
 */
export function wireDynamics(input: AudioNode, eq: EqChain, comp: CompChain, preEq: boolean, dest: AudioNode): void {
  input.disconnect();
  eq.output.disconnect();
  comp.output.disconnect();
  if (preEq) {
    input.connect(comp.input);
    comp.output.connect(eq.input);
    eq.output.connect(dest);
  } else {
    input.connect(eq.input);
    eq.output.connect(comp.input);
    comp.output.connect(dest);
  }
}
