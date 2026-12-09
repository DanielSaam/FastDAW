// PROGRAM EQ: passiver Röhren-Programm-EQ im Stil der klassischen Studio-Shelving-EQs, gedacht
// für Summe und Busse: breite, gutmütige Kurven für Bass und "Luft".
//
//   in ─ LOW BOOST ─ LOW ATTEN ─ HIGH BOOST ─ HIGH ATTEN ─ out
//
// Wie am Original liegen Anhebung und Absenkung im Bass auf verschiedenen Frequenzen: Beide
// zusammen geben den bekannten Trick, viel Tiefbass mit einer Senke knapp darüber.
// Die Knöpfe laufen wie dort von 0 bis 10, nicht in dB.
import type { FxDef, FxProcessor } from './types';

export const LOW_FREQS = [20, 30, 60, 100];
export const HIGH_FREQS = [3000, 5000, 10000, 16000];
export const ATTEN_FREQS = [5000, 10000, 20000];

/** dB pro Skalenteil (0…10) */
export const LOW_BOOST_DB = 1.35;
export const LOW_ATTEN_DB = 1.0;
export const HIGH_BOOST_DB = 1.6;
export const HIGH_ATTEN_DB = 1.6;

/** Filtereinstellungen für eine Knopfstellung (rein rechnerisch, damit testbar). */
export function progEqFilters(p: Record<string, number>, sampleRate: number) {
  const ny = (sampleRate / 2) * 0.9;
  const lf = LOW_FREQS[Math.round(p.lowFreq)] ?? 60;
  const hf = HIGH_FREQS[Math.round(p.highFreq)] ?? 10000;
  const af = ATTEN_FREQS[Math.round(p.attenSel)] ?? 10000;
  // BANDWIDTH 0 = spitz (hohe Güte), 10 = breit
  const q = 2.5 * Math.pow(0.4 / 2.5, p.bandwidth / 10);
  return {
    lowBoost: { freq: lf * 1.5, gain: p.lowBoost * LOW_BOOST_DB },
    lowAtten: { freq: lf * 3, gain: -p.lowAtten * LOW_ATTEN_DB },
    highBoost: { freq: Math.min(hf, ny), q, gain: p.highBoost * HIGH_BOOST_DB },
    highAtten: { freq: Math.min(af, ny), gain: -p.highAtten * HIGH_ATTEN_DB },
  };
}

class ProgEqProcessor implements FxProcessor {
  readonly input: BiquadFilterNode;
  readonly output: BiquadFilterNode;
  private lowAtten: BiquadFilterNode;
  private highBoost: BiquadFilterNode;

  constructor(private ctx: BaseAudioContext) {
    const f = (type: BiquadFilterType) => {
      const n = ctx.createBiquadFilter();
      n.type = type;
      return n;
    };
    this.input = f('lowshelf');
    this.lowAtten = f('lowshelf');
    this.highBoost = f('peaking');
    this.output = f('highshelf');
    this.input.connect(this.lowAtten).connect(this.highBoost).connect(this.output);
  }

  apply(p: Record<string, number>, smooth: boolean): void {
    const s = progEqFilters(p, this.ctx.sampleRate);
    const now = this.ctx.currentTime;
    const set = (a: AudioParam, v: number) => (smooth ? a.setTargetAtTime(v, now, 0.02) : (a.value = v));
    set(this.input.frequency, s.lowBoost.freq);
    set(this.input.gain, s.lowBoost.gain);
    set(this.lowAtten.frequency, s.lowAtten.freq);
    set(this.lowAtten.gain, s.lowAtten.gain);
    set(this.highBoost.frequency, s.highBoost.freq);
    set(this.highBoost.Q, s.highBoost.q);
    set(this.highBoost.gain, s.highBoost.gain);
    set(this.output.frequency, s.highAtten.freq);
    set(this.output.gain, s.highAtten.gain);
  }
}

const k = (v: number) => (v >= 1000 ? `${v / 1000}K` : String(v));

export const PROGEQ: FxDef = {
  type: 'progeq',
  name: 'PROGRAM EQ',
  short: 'PEQ',
  description: 'Röhren-Programm-EQ: breiter Bass und Luft, ideal auf der Summe',
  category: 'color',
  plate: '#6f8394',
  ink: '#f3efe2',
  wide: true,
  // Reihenfolge = Raster in drei Spalten: Bass | Höhen-Anhebung | Höhen-Absenkung
  params: [
    { id: 'lowBoost', label: 'BOOST', min: 0, max: 10, def: 0, step: 0.5, color: '#1d1f22', ends: ['LOW', ''] },
    { id: 'highBoost', label: 'BOOST', min: 0, max: 10, def: 0, step: 0.5, color: '#1d1f22', ends: ['HIGH', ''] },
    { id: 'highAtten', label: 'ATTEN', min: 0, max: 10, def: 0, step: 0.5, color: '#1d1f22', ends: ['HIGH', ''] },
    { id: 'lowAtten', label: 'ATTEN', min: 0, max: 10, def: 0, step: 0.5, color: '#1d1f22', ends: ['LOW', ''] },
    { id: 'bandwidth', label: 'BANDW', min: 0, max: 10, def: 5, step: 0.5, color: '#1d1f22', ends: ['SHP', 'BRD'] },
    { id: 'lowFreq', label: 'LOW CPS', min: 0, max: LOW_FREQS.length - 1, def: 2, options: LOW_FREQS.map(k) },
    { id: 'highFreq', label: 'HIGH KCS', min: 0, max: HIGH_FREQS.length - 1, def: 2, options: HIGH_FREQS.map(k) },
    { id: 'attenSel', label: 'ATTEN SEL', min: 0, max: ATTEN_FREQS.length - 1, def: 1, options: ATTEN_FREQS.map(k) },
  ],
  create: (ctx) => new ProgEqProcessor(ctx),
};
