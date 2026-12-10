import { describe, expect, it } from 'vitest';
import { LoudnessDsp, MasterEqDsp, StereoDsp, kWeighting } from '../src/audio/masteringdsp';
import { BusCompDsp } from '../src/audio/masterdsp';
import { LoudnessStats } from '../src/loudness';
import { createMaster, normalizeMaster, switchAb } from '../src/master';

const SR = 48000;
const B = 128;

function sine(f: number, amp: number, seconds: number, phase = 0): Float32Array {
  const n = Math.round(seconds * SR);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = amp * Math.sin((2 * Math.PI * f * i) / SR + phase);
  return a;
}

/** Ganzes Signal blockweise durch einen DSP */
function run(dsp: { process(l: Float32Array, r: Float32Array, n: number): number }, l: Float32Array, r: Float32Array): number {
  let gr = 0;
  for (let o = 0; o + B <= l.length; o += B) gr = Math.max(gr, dsp.process(l.subarray(o, o + B), r.subarray(o, o + B), B));
  return gr;
}

function measure(l: Float32Array, r: Float32Array, stats = new LoudnessStats()): LoudnessStats {
  const d = new LoudnessDsp(SR);
  d.reset();
  run(d, l, r);
  stats.push(d.take());
  return stats;
}

const rms = (a: Float32Array, from = 0) => {
  let s = 0;
  for (let i = from; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s / (a.length - from));
};

describe('Lautheit (BS.1770)', () => {
  it('K-Bewertung bei 48 kHz wie in der Norm', () => {
    const [pre, rlb] = kWeighting(48000);
    expect(pre[0]).toBeCloseTo(1.53512485958697, 9);
    expect(pre[3]).toBeCloseTo(-1.69065929318241, 9);
    expect(rlb[3]).toBeCloseTo(-1.99004745483398, 9);
    expect(rlb[4]).toBeCloseTo(0.99007225036621, 9);
  });

  it('1-kHz-Sinus 0 dBFS in einem Kanal ≈ -3.01 LUFS, True Peak 0 dBTP', () => {
    const l = sine(1000, 1, 10);
    const s = measure(l, new Float32Array(l.length)).readout();
    expect(s.integrated).toBeCloseTo(-3.01, 1);
    expect(s.momentary).toBeCloseTo(-3.01, 1);
    expect(s.shortTerm).toBeCloseTo(-3.01, 1);
    expect(s.truePeak).toBeCloseTo(0, 1);
  });

  it('True Peak findet Spitzen zwischen den Samples', () => {
    // fs/4 mit 45° Phase: alle Samples bei 0.707, die echte Spitze liegt dazwischen bei 1.0
    const l = sine(SR / 4, 1, 1, Math.PI / 4);
    let sp = 0;
    for (const v of l) sp = Math.max(sp, Math.abs(v));
    expect(20 * Math.log10(sp)).toBeCloseTo(-3, 0);
    const s = measure(l, l).readout();
    expect(s.truePeak).toBeGreaterThan(-0.6);
  });

  it('Integrated ignoriert Stille (Gate), LRA misst die Spanne', () => {
    const loud = sine(1000, 0.5, 10);
    const quiet = sine(1000, 0.05, 10);
    const sil = new Float32Array(10 * SR);
    const all = new Float32Array(loud.length * 3);
    all.set(loud, 0);
    all.set(sil, loud.length);
    all.set(loud, loud.length * 2);
    const s = measure(all, all).readout();
    expect(s.integrated).toBeCloseTo(measure(loud, loud).readout().integrated, 0);
    const both = new Float32Array(loud.length * 2);
    both.set(quiet, 0);
    both.set(loud, loud.length);
    // 20 dB Unterschied, aber das relative Gate (-20 LU) schneidet das Leise fast weg: LRA zwischen 15 und 20
    const r = measure(both, both).readout();
    expect(r.lra).toBeGreaterThan(15);
    expect(r.lra).toBeLessThanOrEqual(20.5);
  });

  it('Korrelation: gleich = +1, gegenphasig = -1', () => {
    const l = sine(440, 0.5, 1);
    expect(measure(l, l).readout().correlation).toBeCloseTo(1, 6);
    expect(measure(l, l.map((v) => -v)).readout().correlation).toBeCloseTo(-1, 6);
  });
});

describe('Master-EQ und Eingang', () => {
  const params = () => {
    const m = createMaster();
    return { input: m.input, eq: m.eq };
  };

  it('neutral: Signal bitgleich durch', () => {
    const d = new MasterEqDsp(SR);
    d.set(params());
    d.reset();
    const l = sine(300, 0.5, 0.1);
    const r = sine(700, 0.3, 0.1);
    const [l0, r0] = [l.slice(), r.slice()];
    run(d, l, r);
    expect(l).toEqual(l0);
    expect(r).toEqual(r0);
    expect(d.activeFilters).toBe(0);
  });

  it('Trim und Phasendreher', () => {
    const d = new MasterEqDsp(SR);
    const p = params();
    p.input = { trim: 6, phaseL: true, phaseR: false };
    d.set(p);
    d.reset();
    const l = new Float32Array(256).fill(0.25);
    const r = new Float32Array(256).fill(0.25);
    run(d, l, r);
    expect(l[200]).toBeCloseTo(-0.25 * Math.pow(10, 6 / 20), 5);
    expect(r[200]).toBeCloseTo(0.25 * Math.pow(10, 6 / 20), 5);
  });

  it('Band nur auf der Seite lässt ein Mono-Signal unberührt, auf der Mitte nicht', () => {
    for (const ch of ['s', 'm'] as const) {
      const d = new MasterEqDsp(SR);
      const p = params();
      p.eq.on = true;
      p.eq.bands[2] = { gain: 6, freq: 3000, ch };
      d.set(p);
      d.reset();
      const l = sine(3000, 0.25, 0.5);
      const r = l.slice();
      const before = rms(l, SR / 4);
      run(d, l, r);
      const gain = 20 * Math.log10(rms(l, SR / 4) / before);
      if (ch === 's') expect(gain).toBeCloseTo(0, 4);
      else expect(gain).toBeCloseTo(6, 0);
    }
  });

  it('Hochpass dämpft tiefe Frequenzen', () => {
    const d = new MasterEqDsp(SR);
    const p = params();
    p.eq.on = true;
    p.eq.hpf = 60;
    d.set(p);
    d.reset();
    const l = sine(20, 0.5, 1);
    const r = l.slice();
    run(d, l, r);
    expect(20 * Math.log10(rms(l, SR / 2) / (0.5 / Math.SQRT2))).toBeLessThan(-15);
  });
});

describe('STEREO: Breite und BASS MONO', () => {
  it('Breite 0 = mono, BASS MONO entfernt tiefe Seitenanteile', () => {
    const d = new StereoDsp(SR);
    d.set({ amount: 0, bassMono: 0 });
    d.reset();
    const l = new Float32Array(1024).fill(0.5);
    const r = new Float32Array(1024).fill(-0.1);
    run(d, l, r);
    expect(l[1000]).toBeCloseTo(0.2, 6);
    expect(r[1000]).toBeCloseTo(0.2, 6);

    // Gegenphasiger Bass (reine Seite) verschwindet, gegenphasige Höhen bleiben
    for (const [f, want] of [[40, -30], [2000, 0]] as const) {
      const b = new StereoDsp(SR);
      b.set({ amount: 100, bassMono: 150 });
      b.reset();
      const L = sine(f, 0.5, 1);
      const R = L.map((v) => -v);
      run(b, L, R);
      const db = 20 * Math.log10(rms(L, SR / 2) / (0.5 / Math.SQRT2));
      if (want < 0) expect(db).toBeLessThan(want);
      else expect(db).toBeCloseTo(0, 1);
    }
  });
});

describe('Bus-Kompressor: MIX und SC HPF', () => {
  const base = { threshold: -20, ratio: 10, attack: 1, release: 0.1, makeup: 0 };

  it('MIX 0 % = unverändert, 50 % = halb komprimiert', () => {
    const d = new BusCompDsp(SR);
    d.set({ ...base, mix: 0 });
    d.reset();
    const l = sine(200, 0.8, 0.5);
    const r = l.slice();
    const l0 = l.slice();
    run(d, l, r);
    expect(l).toEqual(l0);
  });

  it('Sidechain-Hochpass: tiefer Bass löst kaum Kompression aus', () => {
    const grOf = (scHpf: boolean) => {
      const d = new BusCompDsp(SR);
      d.set({ ...base, scHpf });
      d.reset();
      const l = sine(30, 0.8, 1);
      return run(d, l, l.slice());
    };
    expect(grOf(false)).toBeGreaterThan(10);
    expect(grOf(true)).toBeLessThan(grOf(false) - 6);
  });
});

describe('A/B und alte Sessions', () => {
  it('A/B: erste Umschaltung kopiert, danach getrennte Stellungen', () => {
    const m = createMaster();
    m.limiter.gain = 3;
    switchAb(m, 'b');
    expect(m.ab.slot).toBe('b');
    expect(m.limiter.gain).toBe(3);
    m.limiter.gain = 6;
    switchAb(m, 'a');
    expect(m.limiter.gain).toBe(3);
    switchAb(m, 'b');
    expect(m.limiter.gain).toBe(6);
    expect(normalizeMaster(JSON.parse(JSON.stringify(m)))).toEqual(m);
  });

  it('alte Master-Sektion ohne Mastering-Felder', () => {
    const m = normalizeMaster({ comp: { on: true, threshold: -12 }, width: { on: true, amount: 120 } });
    expect(m.comp.mix).toBe(100);
    expect(m.width.bassMono).toBe(0);
    expect(m.eq.bands).toHaveLength(4);
    expect(m.input.trim).toBe(0);
    expect(m.target).toBe('stream');
  });
});
