// Kanal-EQ als Web-Audio-Kette. Dieselbe Klasse läuft live in der Engine und offline beim
// WAV-Export, damit der Bounce exakt so klingt wie die Wiedergabe.
//
//   input ─┬─ Hochpass ─ Band 1 … Band n ─ wet ─┬─ output
//          └──────────────── dry ──────────────┘
//
// EQ IN blendet zwischen wet und dry über (klickfrei), statt die Kette umzustecken.
import { type ChannelEq, eqFilters } from '../eq';

export class EqChain {
  readonly input: GainNode;
  readonly output: GainNode;
  private filters: BiquadFilterNode[] = [];
  private wet: GainNode;
  private dry: GainNode;
  private key = '';
  /** Bei einem Modellwechsel baut die Engine die Kette neu (andere Bänder). */
  readonly model: ChannelEq['model'];

  constructor(private ctx: BaseAudioContext, eq: ChannelEq) {
    this.model = eq.model;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    let node: AudioNode = this.input;
    for (let i = 0; i < eqFilters(eq).length; i++) {
      const f = ctx.createBiquadFilter();
      node.connect(f);
      node = f;
      this.filters.push(f);
    }
    node.connect(this.wet).connect(this.output);
    this.input.connect(this.dry).connect(this.output);
    this.apply(eq, false);
  }

  /** Überträgt die EQ-Einstellungen. smooth = kurze Rampen gegen Knackser beim Drehen. */
  apply(eq: ChannelEq, smooth = true): void {
    const key = JSON.stringify(eq);
    if (key === this.key) return;
    this.key = key;
    const now = this.ctx.currentTime;
    const set = (p: AudioParam, v: number) => {
      if (smooth) p.setTargetAtTime(v, now, 0.015);
      else p.value = v;
    };
    eqFilters(eq).forEach((s, i) => {
      const f = this.filters[i];
      if (!f) return;
      if (f.type !== s.type) f.type = s.type;
      set(f.frequency, s.frequency);
      set(f.Q, s.Q);
      set(f.gain, s.gain);
    });
    set(this.wet.gain, eq.on ? 1 : 0);
    set(this.dry.gain, eq.on ? 0 : 1);
  }

  disconnect(): void {
    this.output.disconnect();
  }
}
