import { describe, expect, it } from 'vitest';
import { BusCompDsp, LimiterDsp } from '../src/audio/masterdsp';
import {
  BUS_ATTACKS,
  BUS_RATIOS,
  BUS_RELEASES,
  busReductionDb,
  createMaster,
  normalizeMaster,
  snap,
  stepFromNorm,
  stepToNorm,
  widthMatrix,
} from '../src/master';
import { createProject, normalizeProject, type Project } from '../src/model';
import { createUnit } from '../src/fx/registry';

const SR = 48000;
const db = (x: number) => 20 * Math.log10(x);

describe('Master-Sektion: Daten', () => {
  it('neue Session: alles überbrückt, Grundstellung', () => {
    const m = createProject().master;
    expect(m.comp.on).toBe(false);
    expect(m.limiter.on).toBe(false);
    expect(m.width.on).toBe(false);
    expect(m.fx).toEqual([]);
    expect(BUS_RATIOS).toContain(m.comp.ratio);
    expect(BUS_RELEASES).toContain(m.comp.release);
  });

  it('alte Session ohne Master-Sektion bekommt die Grundstellung', () => {
    const old = { ...createProject() } as Partial<Project>;
    delete old.master;
    const p = normalizeProject(old as Project);
    expect(p.master).toEqual(createMaster());
  });

  it('kaputte Werte werden repariert, Schalter rasten auf gültige Stellungen', () => {
    const m = normalizeMaster({
      comp: { on: true, threshold: -99, ratio: 5, attack: 2.5, release: 0.5, makeup: Number.NaN },
      fx: [{ type: 'gibtsnicht' }, { type: 'tube', params: { drive: 999 } }],
      width: { on: 'ja', amount: 999 },
      limiter: { on: true, gain: -3, ceiling: 2 },
    });
    expect(m.comp).toEqual({ on: true, threshold: -30, ratio: 4, attack: 3, release: 0, makeup: 0, mix: 100, scHpf: false });
    expect(m.fx).toHaveLength(1);
    expect(m.fx[0].params.drive).toBe(30);
    expect(m.width).toEqual({ on: false, amount: 200, bassMono: 0 });
    expect(m.limiter).toEqual({ on: true, gain: 0, ceiling: 0 });
    expect(normalizeMaster('kaputt')).toEqual(createMaster());
  });

  it('übersteht Speichern und Backup (JSON) unverändert', () => {
    const p = createProject();
    p.master.comp = { on: true, threshold: -14.5, ratio: 10, attack: 30, release: 1.2, makeup: 3.5, mix: 70, scHpf: true };
    p.master.fx.push(createUnit('tape'));
    p.master.width = { on: true, amount: 140, bassMono: 120 };
    p.master.input = { trim: -2.5, phaseL: true, phaseR: false };
    p.master.eq.on = true;
    p.master.eq.hpf = 25;
    p.master.eq.bands[1] = { gain: -1.5, freq: 250, ch: 'm' };
    p.master.target = 'apple';
    p.master.limiter = { on: true, gain: 4.5, ceiling: -1 };
    const back = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(back.master).toEqual(p.master);
  });

  it('Stufenschalter und Rasten', () => {
    expect(snap(8, BUS_RATIOS)).toBe(10);
    expect(snap(0.15, BUS_ATTACKS)).toBe(0.1);
    for (let i = 0; i < BUS_ATTACKS.length; i++) expect(stepFromNorm(stepToNorm(i, BUS_ATTACKS.length), BUS_ATTACKS.length)).toBe(i);
  });

  it('Breiten-Matrix: Mitte bleibt, Seite skaliert', () => {
    expect(widthMatrix(100)).toEqual({ a: 1, b: 0 });
    expect(widthMatrix(0)).toEqual({ a: 0.5, b: 0.5 });
    const { a, b } = widthMatrix(200);
    // Mono-Signal (L = R) bleibt bei jeder Breite gleich laut
    expect(a + b).toBeCloseTo(1, 9);
    // Reines Seitensignal (L = -R) wird verdoppelt
    expect(a - b).toBeCloseTo(2, 9);
  });

  it('Kennlinie: 12 dB über der Schwelle bei 4:1 sind 9 dB Reduktion', () => {
    expect(busReductionDb(-20, 4, -8)).toBeCloseTo(9, 6);
    expect(busReductionDb(-20, 4, -40)).toBe(0);
    expect(busReductionDb(-20, 10, 0)).toBeCloseTo(18, 6);
  });
});

function constant(v: number, n: number): [Float32Array, Float32Array] {
  return [new Float32Array(n).fill(v), new Float32Array(n).fill(v)];
}

describe('Bus-Kompressor (DSP)', () => {
  const base = { threshold: -18, ratio: 4, attack: 1, release: 0.3, makeup: 0 };

  it('regelt auf die statische Kennlinie ein, beide Kanäle gleich', () => {
    const c = new BusCompDsp(SR);
    c.set(base);
    c.reset();
    const [l, r] = constant(0.5, SR / 2);
    r.fill(0.25);
    const gr = c.process(l, r);
    const expected = busReductionDb(-18, 4, db(0.5));
    expect(gr).toBeCloseTo(expected, 1);
    expect(db(l[l.length - 1])).toBeCloseTo(db(0.5) - expected, 1);
    // Stereo-gekoppelt: rechts wird um dasselbe abgesenkt
    expect(l[l.length - 1] / r[r.length - 1]).toBeCloseTo(2, 4);
  });

  it('leise Signale bleiben unberührt, Make-up hebt an', () => {
    const c = new BusCompDsp(SR);
    c.set({ ...base, makeup: 6 });
    c.reset();
    const [l, r] = constant(0.01, 4800);
    expect(c.process(l, r)).toBe(0);
    expect(l[100]).toBeCloseTo(0.01 * Math.pow(10, 6 / 20), 6);
  });

  it('AUTO-Release: nach langer Kompression langsamer zurück als nach kurzer Spitze', () => {
    const releaseAfter = (burst: number) => {
      const c = new BusCompDsp(SR);
      c.set({ ...base, attack: 0.1, release: 0 });
      c.reset();
      const [l, r] = constant(1, burst);
      c.process(l, r);
      // 150 ms Stille, dann ist noch so viel GR übrig:
      const [sl, sr] = constant(0, SR * 0.15);
      c.process(sl, sr);
      const [pl, pr] = constant(1e-3, 128);
      return c.process(pl, pr);
    };
    const short = releaseAfter(SR * 0.01);
    const long = releaseAfter(SR * 3);
    expect(long).toBeGreaterThan(short * 3);
  });
});

describe('Limiter (DSP)', () => {
  it('True Peak: auch die Spitzen zwischen den Samples bleiben unter der Decke', () => {
    // Sinus bei fs/4 mit 45° Phase: alle Samples liegen bei ±0,707 · A, die echte Spitze bei A
    const run = () => {
      const lim = new LimiterDsp(SR);
      lim.set({ gain: 0, ceiling: -1 });
      lim.reset();
      const n = 128 * 40;
      const x = new Float32Array(n).map((_, i) => 1.2 * Math.sin((Math.PI / 2) * i + Math.PI / 4));
      const l = x.slice();
      const r = x.slice();
      for (let o = 0; o < n; o += 128) lim.process(l.subarray(o, o + 128), r.subarray(o, o + 128));
      // Echte Spitze des Ausgangs: Amplitude der fs/4-Schwingung aus zwei benachbarten Samples
      let tp = 0;
      for (let i = n / 2; i < n - 1; i++) tp = Math.max(tp, Math.hypot(l[i], l[i + 1]));
      return { tp, sample: Math.max(...l.subarray(n / 2).map(Math.abs)) };
    };
    const ceil = Math.pow(10, -1 / 20);
    const { tp, sample } = run();
    expect(sample).toBeLessThanOrEqual(ceil + 1e-6);
    // Ohne True-Peak läge die echte Spitze bei ceil / 0,707 = +3 dB über der Decke
    expect(20 * Math.log10(tp / ceil)).toBeLessThan(0.1);
  });

  it('nichts geht über die Decke, auch bei harten Spitzen', () => {
    const lim = new LimiterDsp(SR);
    lim.set({ gain: 12, ceiling: -1 });
    lim.reset();
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    const ceil = Math.pow(10, -1 / 20);
    let max = 0;
    let maxGr = 0;
    for (let block = 0; block < 400; block++) {
      const l = new Float32Array(128).map(() => rnd() * (block % 7 === 0 ? 1 : 0.3));
      const r = new Float32Array(128).map(() => rnd() * 0.5);
      if (block === 200) l[60] = 1; // einzelner Klick
      maxGr = Math.max(maxGr, lim.process(l, r));
      for (let i = 0; i < 128; i++) max = Math.max(max, Math.abs(l[i]), Math.abs(r[i]));
    }
    expect(max).toBeLessThanOrEqual(ceil + 1e-6);
    // Die Spitzen kamen vor allem über die Regelung, nicht über den Notbegrenzer: viel GR gemeldet
    expect(maxGr).toBeGreaterThan(10);
  });

  it('leises Signal kommt unverändert, nur um die Vorausschau verzögert', () => {
    const lim = new LimiterDsp(SR);
    lim.set({ gain: 0, ceiling: -0.3 });
    lim.reset();
    const n = 512;
    const x = new Float32Array(n).map((_, i) => 0.5 * Math.sin(i / 7));
    const l = x.slice();
    const r = x.slice();
    expect(lim.process(l, r)).toBe(0);
    const d = lim.latency;
    expect(d).toBeGreaterThan(0);
    for (let i = d; i < n; i++) expect(l[i]).toBeCloseTo(x[i - d], 6);
  });

  it('Spitze wird rechtzeitig abgefangen (Regelung, nicht Clipper)', () => {
    const lim = new LimiterDsp(SR);
    lim.set({ gain: 0, ceiling: -6 });
    lim.reset();
    const l = new Float32Array(1024).fill(0.1);
    l[500] = 1;
    const r = l.slice();
    lim.process(l, r);
    const ceil = Math.pow(10, -6 / 20);
    const at = 500 + lim.latency;
    expect(l[at]).toBeLessThanOrEqual(ceil + 1e-6);
    // Der Clipper hätte die Spitze auf exakt ceil geklemmt; die Regelung landet knapp darunter oder genau drauf
    expect(l[at]).toBeGreaterThan(ceil * 0.9);
    // Davor wird schon sanft abgesenkt (Vorausschau), danach erholt es sich
    expect(l[at - 10]).toBeLessThan(0.1);
    expect(l[1023]).toBeGreaterThan(l[at + 5]);
  });
});

describe('PROGRAM EQ', () => {
  it('Grundstellung ist neutral, Bass-Trick: Anhebung tiefer als Absenkung', async () => {
    const { PROGEQ, progEqFilters } = await import('../src/fx/progeq');
    const { defaultParams } = await import('../src/fx/registry');
    const flat = progEqFilters(defaultParams(PROGEQ), 48000);
    expect([flat.lowBoost.gain, flat.lowAtten.gain, flat.highBoost.gain, flat.highAtten.gain].every((g) => g === 0)).toBe(true);
    const f = progEqFilters({ ...defaultParams(PROGEQ), lowBoost: 10, lowAtten: 10 }, 48000);
    expect(f.lowBoost.gain).toBeGreaterThan(0);
    expect(f.lowAtten.gain).toBeLessThan(0);
    expect(f.lowAtten.freq).toBeGreaterThan(f.lowBoost.freq);
    // Hohe Frequenzen bleiben unter Nyquist, auch bei 22,05 kHz Abtastrate
    const hi = progEqFilters({ ...defaultParams(PROGEQ), highFreq: 5, attenSel: 2 }, 22050);
    expect(hi.highBoost.freq).toBeLessThan(11025);
    expect(hi.highAtten.freq).toBeLessThan(11025);
  });
});
