// REVERB: Hall mit Platte, Feder oder Raum. Gedacht für den AUX-Return (MIX 100 %), geht aber
// auch als Insert.
//
//   in ─┬─ PRE-DELAY ─ Convolver (A/B) ─ LOW CUT ─ HIGH CUT ─ wet ─┬─ out
//       └──────────────────────── dry ─────────────────────────────┘
//
// Die Impulsantwort wird rechnerisch erzeugt (reverbir.ts). Ändert sich TYPE oder DECAY, rechnet
// das Modul eine neue und blendet live klickfrei vom alten auf den neuen Convolver über.
// LOW CUT und HIGH CUT sind normale Filter dahinter, die drehen also ohne Neuberechnung.
import type { FxDef, FxProcessor } from './types';
import { REVERB_TYPES, generateIr } from './reverbir';
import { unplug } from '../audio/unplug';

/** So lange nach der letzten Knopfbewegung wird die neue Impulsantwort gerechnet (ms) */
const IR_DEBOUNCE = 90;
const XFADE = 0.04;

class ReverbProcessor implements FxProcessor {
  readonly input: GainNode;
  readonly output: GainNode;
  private pre: DelayNode;
  private conv: ConvolverNode | null = null;
  private convGain: GainNode | null = null;
  private low: BiquadFilterNode;
  private high: BiquadFilterNode;
  private wet: GainNode;
  private dry: GainNode;
  private irKey = '';
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.pre = ctx.createDelay(0.3);
    this.low = ctx.createBiquadFilter();
    this.low.type = 'highpass';
    this.low.Q.value = 0.6;
    this.high = ctx.createBiquadFilter();
    this.high.type = 'lowpass';
    this.high.Q.value = 0.6;
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.input.connect(this.pre);
    this.low.connect(this.high).connect(this.wet).connect(this.output);
    this.input.connect(this.dry).connect(this.output);
  }

  apply(p: Record<string, number>, smooth: boolean): void {
    const now = this.ctx.currentTime;
    const set = (a: AudioParam, v: number) => (smooth ? a.setTargetAtTime(v, now, 0.02) : (a.value = v));
    const ny = this.ctx.sampleRate / 2;
    set(this.pre.delayTime, p.predelay / 1000);
    set(this.low.frequency, Math.min(p.lowcut, ny * 0.9));
    set(this.high.frequency, Math.min(p.tone, ny * 0.9));
    const mix = p.mix / 100;
    // Gleichleistungs-Überblendung, damit MIX 50 % nicht leiser klingt
    set(this.wet.gain, Math.sin((mix * Math.PI) / 2));
    set(this.dry.gain, Math.cos((mix * Math.PI) / 2));
    const key = `${Math.round(p.type)}:${p.decay}`;
    if (key === this.irKey) return;
    this.irKey = key;
    if (!smooth || !this.conv) {
      this.swap(p.type, p.decay, false);
      return;
    }
    // Beim Drehen nicht bei jedem Schritt neu rechnen
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.swap(p.type, p.decay, true);
    }, IR_DEBOUNCE);
  }

  /** Anstehende Neuberechnung der Impulsantwort verwerfen (das Modul ist weg). */
  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.input.disconnect();
    this.output.disconnect();
  }

  /** Neue Impulsantwort in einen frischen Convolver laden und überblenden */
  private swap(type: number, decay: number, smooth: boolean): void {
    const ctx = this.ctx;
    const [l, r] = generateIr(type, decay, ctx.sampleRate);
    const buf = ctx.createBuffer(2, l.length, ctx.sampleRate);
    buf.copyToChannel(l, 0);
    buf.copyToChannel(r, 1);
    const conv = ctx.createConvolver();
    conv.normalize = true;
    conv.buffer = buf;
    const g = ctx.createGain();
    this.pre.connect(conv).connect(g).connect(this.low);
    const old = this.conv;
    const oldGain = this.convGain;
    this.conv = conv;
    this.convGain = g;
    if (!old || !oldGain) return;
    if (!smooth) {
      unplug(this.pre, old, 'Hall');
      oldGain.disconnect();
      return;
    }
    const now = ctx.currentTime;
    g.gain.setValueAtTime(0, now);
    g.gain.linearRampToValueAtTime(1, now + XFADE);
    oldGain.gain.setValueAtTime(1, now);
    oldGain.gain.linearRampToValueAtTime(0, now + XFADE);
    unplug(this.pre, old, 'Hall');
    setTimeout(() => oldGain.disconnect(), (XFADE + 0.05) * 1000);
  }
}

export const REVERB: FxDef = {
  type: 'reverb',
  name: 'PLATE · SPRING',
  short: 'VERB',
  description: 'Hall: Platte, Feder oder Raum. Am besten auf einem AUX-Return mit MIX 100 %',
  category: 'space',
  plate: '#2f3a44',
  ink: '#d8e4ee',
  wide: true,
  params: [
    { id: 'decay', label: 'DECAY', min: 0.3, max: 8, def: 2.2, log: true, step: 0.1, unit: 's', color: '#4f86c6' },
    { id: 'predelay', label: 'PRE-DLY', min: 0, max: 250, def: 20, step: 1, unit: 'ms', color: '#2b2d31' },
    { id: 'tone', label: 'HIGH CUT', min: 1500, max: 16000, def: 7000, log: true, step: 10, unit: 'Hz', color: '#d8d4c8' },
    { id: 'lowcut', label: 'LOW CUT', min: 40, max: 1000, def: 150, log: true, step: 1, unit: 'Hz', color: '#d8d4c8' },
    { id: 'mix', label: 'MIX', min: 0, max: 100, def: 100, step: 1, unit: '%', color: '#c8302a', ends: ['DRY', 'WET'] },
    { id: 'type', label: 'TYPE', min: 0, max: REVERB_TYPES.length - 1, def: 0, options: [...REVERB_TYPES] },
  ],
  tail: (p) => (p.mix > 0 ? p.decay + p.predelay / 1000 : 0),
  create: (ctx) => new ReverbProcessor(ctx),
};
