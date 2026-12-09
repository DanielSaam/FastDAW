import { describe, expect, it } from 'vitest';
import { type ChannelComp, createComp } from '../src/comp';
import { type ChannelEq, createEq, eqResponseDb } from '../src/eq';
import { ChannelCompDsp } from '../src/audio/fxdsp';
import { ChannelStripDsp } from '../src/audio/stripdsp';

const SR = 48000;

function eqOn(model: 'brit' | 'nash' = 'brit'): ChannelEq {
  const eq = createEq(model);
  eq.on = true;
  eq.hpf = 80;
  eq.bands[0].gain = 4;
  eq.bands[1].gain = -6;
  eq.bands[eq.bands.length - 1].gain = 3;
  return eq;
}

function compOff(): ChannelComp {
  return { ...createComp(), on: false };
}

/** Rechnet ein Signal blockweise durch den Kanalzug */
function run(dsp: ChannelStripDsp, l: Float32Array, r = l, block = 128): number {
  let gr = 0;
  for (let i = 0; i < l.length; i += block) {
    const a = l.subarray(i, i + block);
    const b = r === l ? a : r.subarray(i, i + block);
    gr = Math.max(gr, dsp.process(a, b, a.length));
  }
  return gr;
}

/** Pegel eines Sinus nach dem Kanalzug in dB (eingeschwungen) */
function sineGainDb(eq: ChannelEq, f: number): number {
  const dsp = new ChannelStripDsp(SR);
  dsp.set({ eq, comp: compOff() });
  dsp.reset();
  const n = SR;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.25 * Math.sin((2 * Math.PI * f * i) / SR);
  run(dsp, x);
  // Effektivwert über eine volle Sekundenhälfte (ganzzahlige Perioden bei den Testfrequenzen)
  let sum = 0;
  for (let i = n / 2; i < n; i++) sum += x[i] * x[i];
  return 20 * Math.log10(Math.sqrt(sum / (n / 2)) / (0.25 * Math.SQRT1_2));
}

describe('ChannelStripDsp', () => {
  it('trifft den Frequenzgang der BiquadFilterNode-Formeln (beide Modelle)', () => {
    for (const model of ['brit', 'nash'] as const) {
      const eq = eqOn(model);
      if (model === 'nash') eq.lpf = 12000;
      for (const f of [40, 100, 300, 1000, 3000, 8000, 14000]) {
        const want = eqResponseDb(eq, [f], SR)[0];
        expect(sineGainDb(eq, f)).toBeCloseTo(want, 1);
      }
    }
  });

  it('rechnet neutrale Filter nicht mit', () => {
    const dsp = new ChannelStripDsp(SR);
    const eq = createEq('brit');
    eq.on = true;
    eq.bands[1].gain = 5;
    dsp.set({ eq, comp: compOff() });
    expect(dsp.activeFilters).toBe(1);
  });

  it('lässt ein Band nach dem Zurückdrehen auf 0 dB ausgleiten und nimmt es dann heraus', () => {
    const dsp = new ChannelStripDsp(SR);
    const eq = createEq('brit');
    eq.on = true;
    eq.bands[1].gain = 5;
    dsp.set({ eq, comp: compOff() });
    eq.bands[1].gain = 0;
    dsp.set({ eq: structuredClone(eq), comp: compOff() });
    const x = new Float32Array(128);
    dsp.process(x, x);
    expect(dsp.activeFilters).toBe(1);
    run(dsp, new Float32Array(SR / 5));
    expect(dsp.activeFilters).toBe(0);
  });

  it('Kompressor allein klingt wie der bisherige Kanal-Kompressor', () => {
    const comp: ChannelComp = {
      ...createComp(),
      on: true,
      threshold: -24,
      ratio: 6,
    };
    const eq = { ...createEq('brit'), on: false };
    const dsp = new ChannelStripDsp(SR);
    dsp.set({ eq, comp });
    dsp.reset();
    const ref = new ChannelCompDsp(SR);
    ref.set({
      threshold: -24,
      ratio: 6,
      attack: comp.attack,
      release: comp.release,
      makeup: comp.makeup,
    });
    ref.reset();
    const a = new Float32Array(SR / 2);
    for (let i = 0; i < a.length; i++) a[i] = 0.8 * Math.sin(i / 7) * (i > SR / 8 ? 1 : 0.1);
    const b = a.slice();
    const gr = run(dsp, a);
    for (let i = 0; i < b.length; i += 128) {
      const blk = b.subarray(i, i + 128);
      ref.process(blk, blk);
    }
    expect(gr).toBeGreaterThan(5);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i] - b[i]));
    expect(diff).toBeLessThan(1e-6);
  });

  it('PRE EQ: Kompressor vor dem EQ ergibt ein anderes Ergebnis als danach', () => {
    const comp: ChannelComp = {
      ...createComp(),
      on: true,
      threshold: -30,
      ratio: 8,
    };
    const eq = eqOn();
    eq.bands[1].gain = 12;
    const sig = new Float32Array(SR / 4);
    for (let i = 0; i < sig.length; i++) sig[i] = 0.5 * Math.sin(i / 3) + 0.3 * Math.sin(i / 40);
    const out = (preEq: boolean) => {
      const dsp = new ChannelStripDsp(SR);
      dsp.set({ eq, comp: { ...comp, preEq } });
      dsp.reset();
      const x = sig.slice();
      run(dsp, x);
      return x;
    };
    const a = out(false);
    const b = out(true);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i] - b[i]));
    expect(diff).toBeGreaterThan(0.01);
  });

  it('EQ IN blendet ohne Sprung über', () => {
    const dsp = new ChannelStripDsp(SR);
    const eq = eqOn();
    eq.on = false;
    dsp.set({ eq, comp: compOff() });
    dsp.reset();
    const x = new Float32Array(SR / 10).fill(0.5);
    run(dsp, x.subarray(0, 1280));
    dsp.set({ eq: { ...eq, on: true }, comp: compOff() });
    run(dsp, x.subarray(1280));
    let jump = 0;
    for (let i = 1; i < x.length; i++) jump = Math.max(jump, Math.abs(x[i] - x[i - 1]));
    expect(jump).toBeLessThan(0.02);
  });

  it('Stereo: beide Kanäle getrennt gefiltert, Mono rechnet nur einen', () => {
    const eq = eqOn();
    const l = new Float32Array(4096);
    for (let i = 0; i < l.length; i++) l[i] = Math.sin(i / 5);
    const r = new Float32Array(4096);
    const dsp = new ChannelStripDsp(SR);
    dsp.set({ eq, comp: compOff() });
    dsp.reset();
    run(dsp, l, r);
    expect(r.every((v) => v === 0)).toBe(true);
    const m = new Float32Array(4096);
    for (let i = 0; i < m.length; i++) m[i] = Math.sin(i / 5);
    const mono = new ChannelStripDsp(SR);
    mono.set({ eq, comp: compOff() });
    mono.reset();
    run(mono, m);
    expect(Math.max(...m.map((v, i) => Math.abs(v - l[i])))).toBeLessThan(1e-6);
  });
});
