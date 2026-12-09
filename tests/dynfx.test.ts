import { describe, expect, it } from 'vitest';
import {
  DeEsserDsp,
  FET_ALL,
  FetDsp,
  GateDsp,
  OptoDsp,
  fetAttack,
  fetReduction,
  fetRelease,
  kneeReduction,
  optoThreshold,
} from '../src/audio/fxdsp';
import { chorusAgeHz, chorusVoices } from '../src/fx/chorus';
import { createUnit, defaultParams, formatParam, fxDef, normalizeRack } from '../src/fx/registry';

const SR = 48000;
const db = (x: number) => 20 * Math.log10(x);

function sine(freq: number, amp: number, n: number): [Float32Array, Float32Array] {
  const l = new Float32Array(n);
  for (let i = 0; i < n; i++) l[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  return [l, l.slice()];
}

function constant(v: number, n: number): [Float32Array, Float32Array] {
  return [new Float32Array(n).fill(v), new Float32Array(n).fill(v)];
}

/** In 128er-Blöcken verarbeiten wie der Worklet; liefert die GR des letzten Blocks */
function run(dsp: { process(l: Float32Array, r: Float32Array, n?: number): number }, l: Float32Array, r: Float32Array): number {
  let gr = 0;
  for (let o = 0; o < l.length; o += 128) gr = dsp.process(l.subarray(o, o + 128), r.subarray(o, o + 128), Math.min(128, l.length - o));
  return gr;
}

const peak = (x: Float32Array, from = 0) => x.subarray(from).reduce((m, v) => Math.max(m, Math.abs(v)), 0);

function make<T extends { set(p: Record<string, number>): void; reset(): void }>(dsp: T, type: string, p: Record<string, number> = {}): T {
  dsp.set({ ...defaultParams(fxDef(type)!), ...p });
  dsp.reset();
  return dsp;
}

describe('Neue Rack-Module: Registry', () => {
  it('alle fünf sind eingetragen, laden und überstehen normalizeRack', () => {
    for (const type of ['opto', 'fet', 'deesser', 'gate', 'chorus']) {
      const def = fxDef(type)!;
      expect(def).toBeDefined();
      const rack = normalizeRack([createUnit(type)]);
      expect(rack[0].params).toEqual(defaultParams(def));
    }
  });

  it('keine Markennamen auf den Frontplatten', () => {
    for (const type of ['opto', 'fet', 'deesser', 'gate', 'chorus']) {
      const d = fxDef(type)!;
      expect(`${d.name} ${d.description}`).not.toMatch(/LA-?2A|1176|Urei|Universal Audio|Teletronix|Juno|Roland|Drawmer|dbx|Boss/i);
    }
  });

  it('Anzeigen: Bereich ohne Vorzeichen, kurze Zeiten mit Nachkommastelle', () => {
    const gate = fxDef('gate')!;
    expect(formatParam(gate.params.find((p) => p.id === 'range')!, 40)).toBe('40 dB');
    expect(formatParam(gate.params.find((p) => p.id === 'attack')!, 0.5)).toBe('0.5 ms');
    expect(formatParam(fxDef('chorus')!.params[0], 0.6)).toBe('0.60 Hz');
  });
});

describe('Kennlinien', () => {
  it('weiches Knie: stetig, außerhalb exakt', () => {
    expect(kneeReduction(-10, 4, 6)).toBe(0);
    expect(kneeReduction(10, 4, 6)).toBeCloseTo(7.5, 6);
    expect(kneeReduction(3, 4, 6)).toBeCloseTo(0.75 * 3, 6);
    expect(kneeReduction(-3, 4, 6)).toBeCloseTo(0, 6);
  });

  it('FET: ATTACK/RELEASE 7 ist am schnellsten, Bereiche wie am Original', () => {
    expect(fetAttack(1)).toBeCloseTo(800e-6, 9);
    expect(fetAttack(7)).toBeCloseTo(20e-6, 9);
    expect(fetRelease(1)).toBeCloseTo(1.1, 6);
    expect(fetRelease(7)).toBeCloseTo(0.05, 6);
  });

  it('FET ALL: Kennlinie kippt, lautere Spitzen kommen leiser heraus', () => {
    const out = (inDb: number) => inDb - fetReduction(FET_ALL, inDb);
    expect(out(0)).toBeLessThan(out(-10));
    // Normale Tasten: Ausgang steigt weiter, nur flacher
    const out4 = (inDb: number) => inDb - fetReduction(0, inDb);
    expect(out4(0)).toBeGreaterThan(out4(-10));
    // Stetig am Knie
    expect(fetReduction(FET_ALL, -15 + 3 - 1e-9)).toBeCloseTo(fetReduction(FET_ALL, -15 + 3 + 1e-9), 4);
  });
});

describe('OPTO (DSP)', () => {
  it('PEAK REDUCTION zugedreht: kein Eingriff bei normalem Pegel', () => {
    expect(optoThreshold(0)).toBeCloseTo(0, 6);
    const o = make(new OptoDsp(SR), 'opto', { peak: 0, gain: 0 });
    const [l, r] = sine(440, 0.3, SR);
    expect(run(o, l, r)).toBeLessThan(0.05);
  });

  it('mehr PEAK REDUCTION = mehr GR; LIMIT regelt stärker als COMP', () => {
    const gr = (p: Record<string, number>) => {
      const [l, r] = sine(220, 0.5, SR);
      return run(make(new OptoDsp(SR), 'opto', p), l, r);
    };
    expect(gr({ peak: 60 })).toBeGreaterThan(gr({ peak: 30 }));
    expect(gr({ peak: 60, mode: 1 })).toBeGreaterThan(gr({ peak: 60, mode: 0 }) + 3);
  });

  it('Freigabe zweistufig: nach langer Kompression bleibt mehr GR stehen als nach kurzer', () => {
    const after = (burst: number) => {
      const o = make(new OptoDsp(SR), 'opto', { peak: 70 });
      const [l, r] = sine(220, 0.7, burst);
      run(o, l, r);
      const [sl, sr] = constant(0, SR * 0.3);
      return run(o, sl, sr);
    };
    expect(after(SR * 3)).toBeGreaterThan(after(SR * 0.05) * 2);
  });

  it('Stereo gekoppelt und GAIN hebt an', () => {
    const o = make(new OptoDsp(SR), 'opto', { peak: 0, gain: 6 });
    const [l, r] = constant(0.01, 4096);
    r.fill(0.005);
    run(o, l, r);
    expect(l[4000]).toBeCloseTo(0.01 * Math.pow(10, 6 / 20), 4);
    // Röhrenstufe rundet minimal, darum nur ungefähr 2:1
    expect(l[4000] / r[4000]).toBeCloseTo(2, 2);
  });
});

describe('FET (DSP)', () => {
  it('regelt auf die statische Kennlinie ein', () => {
    const f = make(new FetDsp(SR), 'fet', { input: 0, output: 0, ratio: 0 });
    const [l, r] = constant(0.5, SR / 2);
    const gr = run(f, l, r);
    expect(gr).toBeCloseTo(fetReduction(0, db(0.5)), 0);
  });

  it('sehr schnelles Ansprechen: nach 1 ms ist die Regelung fast unten', () => {
    const f = make(new FetDsp(SR), 'fet', { attack: 4, ratio: 3 });
    const [l, r] = constant(0.8, Math.round(SR * 0.001));
    const gr = f.process(l, r);
    expect(gr).toBeGreaterThan(fetReduction(3, db(0.8)) * 0.9);
  });

  it('MIX 0 lässt das Signal unverändert durch', () => {
    const f = make(new FetDsp(SR), 'fet', { input: 20, mix: 0 });
    const [l, r] = sine(300, 0.5, 2048);
    const ref = l.slice();
    run(f, l, r);
    for (let i = 0; i < ref.length; i += 97) expect(l[i]).toBeCloseTo(ref[i], 6);
  });
});

describe('DE-ESSER (DSP)', () => {
  it('reagiert auf Zischen, nicht auf Tiefen; RANGE begrenzt', () => {
    const gr = (freq: number, p: Record<string, number> = {}) => {
      const [l, r] = sine(freq, 0.5, SR / 4);
      return run(make(new DeEsserDsp(SR), 'deesser', p), l, r);
    };
    expect(gr(200)).toBeLessThan(0.1);
    expect(gr(8000)).toBeGreaterThan(5);
    expect(gr(8000, { range: 4 })).toBeLessThanOrEqual(4.0001);
  });

  it('SPLIT lässt die Tiefen unberührt, WIDE senkt alles ab', () => {
    const level = (mode: number) => {
      const d = make(new DeEsserDsp(SR), 'deesser', { mode, range: 12 });
      const [l, r] = sine(200, 0.3, SR / 4);
      const [h] = sine(8000, 0.5, SR / 4);
      for (let i = 0; i < l.length; i++) {
        l[i] += h[i];
        r[i] = l[i];
      }
      run(d, l, r);
      // Tiefen-Anteil grob über einen gleitenden Mittelwert (unterdrückt die 8 kHz)
      let sum = 0;
      const from = SR / 8;
      for (let i = from; i < l.length; i++) {
        let m = 0;
        for (let k = 0; k < 6; k++) m += l[i - k];
        sum += (m / 6) ** 2;
      }
      return Math.sqrt(sum / (l.length - from));
    };
    const split = level(0);
    const wide = level(1);
    expect(split).toBeGreaterThan(0.3 * 0.68);
    expect(wide).toBeLessThan(split * 0.7);
  });

  it('LISTEN gibt nur das Sidechain-Band aus', () => {
    const d = make(new DeEsserDsp(SR), 'deesser', { listen: 1 });
    const [l, r] = sine(150, 0.5, SR / 4);
    run(d, l, r);
    expect(peak(l, SR / 8)).toBeLessThan(0.01);
  });
});

describe('GATE (DSP)', () => {
  it('leise unter THRESH: zu um RANGE; laut: offen', () => {
    const g = make(new GateDsp(SR), 'gate', { thresh: -30, range: 40 });
    const [ql, qr] = sine(200, 0.005, SR / 2);
    expect(run(g, ql, qr)).toBeCloseTo(40, 0);
    const [ll, lr] = sine(200, 0.5, SR / 4);
    run(g, ll, lr);
    const [l2, r2] = sine(200, 0.5, 512);
    expect(run(g, l2, r2)).toBeLessThan(0.1);
  });

  it('RANGE 80 schließt ganz', () => {
    const g = make(new GateDsp(SR), 'gate', { thresh: -20, range: 80, release: 5 });
    const [l, r] = sine(200, 0.01, SR / 2);
    run(g, l, r);
    expect(peak(l, SR / 4)).toBe(0);
  });

  it('HOLD hält offen, danach schließt RELEASE', () => {
    const g = make(new GateDsp(SR), 'gate', { thresh: -30, range: 60, hold: 200, release: 10 });
    const [l, r] = sine(200, 0.5, SR / 10);
    run(g, l, r);
    const [h1, h2] = constant(0, Math.round(SR * 0.1));
    expect(run(g, h1, h2)).toBeLessThan(0.1);
    const [s1, s2] = constant(0, Math.round(SR * 0.3));
    expect(run(g, s1, s2)).toBeGreaterThan(50);
  });

  it('KEY HPF: Tiefen öffnen das Gate nicht mehr', () => {
    const gr = (key: number) => {
      const g = make(new GateDsp(SR), 'gate', { thresh: -20, range: 40, key });
      const [l, r] = sine(60, 0.3, SR / 2);
      return run(g, l, r);
    };
    expect(gr(20)).toBeLessThan(0.1);
    expect(gr(2000)).toBeGreaterThan(30);
  });
});

describe('CHORUS', () => {
  it('Modi: I eine Stimme, II zwei, ENS drei um 120° versetzt', () => {
    expect(chorusVoices(0)).toHaveLength(1);
    expect(chorusVoices(1)).toHaveLength(2);
    expect(chorusVoices(2).map((v) => v.phase)).toEqual([0, 120, 240]);
  });

  it('AGE dunkelt ab', () => {
    expect(chorusAgeHz(0)).toBeCloseTo(14000, 0);
    expect(chorusAgeHz(100)).toBeCloseTo(3800, 0);
    expect(chorusAgeHz(50)).toBeLessThan(chorusAgeHz(20));
  });
});
