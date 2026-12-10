import { describe, expect, it } from 'vitest';
import { createMaster, normalizeMaster, normalizeSnapshot, switchAb } from '../src/master';
import {
  FACTORY_PRESETS,
  applyPreset,
  findPreset,
  loadUserPresets,
  presetFrom,
  presetModified,
  saveUserPresets,
  storeUserPreset,
} from '../src/masterpresets';
import { AssistMeter, suggestMaster, spectrumDeviation } from '../src/masterassist';
import { SPEC_POINTS, SPEC_TILT, specFreq, spectrumPoints } from '../src/spectrum';
import type { LoudnessReadout } from '../src/loudness';

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('Mastering-Presets', () => {
  it('Werk-Presets sind gültige Stellungen mit eindeutigen Namen', () => {
    expect(FACTORY_PRESETS.length).toBeGreaterThanOrEqual(8);
    expect(new Set(FACTORY_PRESETS.map((p) => p.name)).size).toBe(FACTORY_PRESETS.length);
    for (const p of FACTORY_PRESETS) {
      // Werte liegen auf den Rasten: Normalisieren ändert nichts
      expect(normalizeSnapshot(p.snap)).toEqual(p.snap);
      expect(p.snap.limiter.on).toBe(true);
    }
  });

  it('Preset laden setzt Stellung und Ziel, Rack und A/B-Gegenstück bleiben', () => {
    const m = createMaster();
    m.fx = [{ id: 'tape', on: true, params: {} } as never];
    switchAb(m, 'b');
    const other = JSON.stringify(m.ab.other);
    const rap = FACTORY_PRESETS.find((p) => p.id === 'rap')!;
    applyPreset(m, rap);
    expect(m.target).toBe('club');
    expect(m.preset).toBe(rap.name);
    expect(m.limiter.gain).toBe(rap.snap.limiter.gain);
    expect(m.fx).toHaveLength(1);
    expect(JSON.stringify(m.ab.other)).toBe(other);
    expect(presetModified(m, rap)).toBe(false);
    m.eq.bands[0].gain += 0.5;
    expect(presetModified(m, rap)).toBe(true);
  });

  it('A/B nimmt den Preset-Namen mit', () => {
    const m = createMaster();
    applyPreset(m, FACTORY_PRESETS[1]);
    switchAb(m, 'b');
    applyPreset(m, FACTORY_PRESETS[2]);
    switchAb(m, 'a');
    expect(m.preset).toBe(FACTORY_PRESETS[1].name);
    expect(normalizeMaster(JSON.parse(JSON.stringify(m))).ab.other!.preset).toBe(FACTORY_PRESETS[2].name);
  });

  it('eigene Presets speichern und wieder laden', () => {
    const store = memStore();
    const m = createMaster();
    m.limiter.on = true;
    m.limiter.gain = 3.5;
    m.target = 'apple';
    let list = storeUserPreset([], presetFrom(m, 'MEIN SONG'));
    list = storeUserPreset(list, presetFrom(m, 'MEIN SONG'));
    expect(list).toHaveLength(1);
    saveUserPresets(list, store);
    const back = loadUserPresets(store);
    expect(back).toHaveLength(1);
    expect(back[0].snap.limiter.gain).toBe(3.5);
    expect(back[0].target).toBe('apple');
    expect(findPreset('MEIN SONG', back)?.id).toBe('user:MEIN SONG');
    expect(loadUserPresets({ getItem: () => '{kaputt' })).toEqual([]);
  });
});

const readout = (over: Partial<LoudnessReadout> = {}): LoudnessReadout => ({
  momentary: -14, shortTerm: -14, integrated: -14, lra: 5, truePeak: -1, correlation: 0.9, seconds: 30, ...over,
});

/** Ausgewogenes Spektrum genau auf dem Referenzverlauf, optional mit Buckel */
const refSpectrum = (bump?: { f0: number; f1: number; db: number }) =>
  Float32Array.from({ length: SPEC_POINTS }, (_, i) => {
    const f = specFreq(i + 0.5);
    return -40 - SPEC_TILT * Math.log2(f / 1000) + (bump && f >= bump.f0 && f <= bump.f1 ? bump.db : 0);
  });

describe('Mastering-Assistent', () => {
  it('Spektrum-Stützstellen mitteln die Leistung (weißes Rauschen ist flach)', () => {
    let seed = 1;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
    const acc = new Float64Array(SPEC_POINTS);
    for (let k = 0; k < 40; k++) {
      const x = Float32Array.from({ length: 4096 }, rnd);
      spectrumPoints(x, 48000).forEach((v, i) => (acc[i] += Math.pow(10, v / 10)));
    }
    const db = (lo: number, hi: number) => {
      let s = 0, n = 0;
      for (let i = 0; i < SPEC_POINTS; i++) {
        if (specFreq(i) >= lo && specFreq(i + 1) <= hi) {
          s += acc[i];
          n++;
        }
      }
      return 10 * Math.log10(s / n);
    };
    expect(Math.abs(db(300, 1000) - db(5000, 15000))).toBeLessThan(1);
  });

  it('ausgewogener Song: EQ bleibt, Limiter bringt ihn aufs Ziel', () => {
    const m = createMaster();
    const r = suggestMaster(m, { spectrum: refSpectrum(), loudness: readout({ integrated: -20 }), correlation: 0.9, masterDb: 0, style: { low: 0, high: 0 } });
    expect(r.snap.eq.bands.map((b) => b.gain)).toEqual([0, 0, 0, 0]);
    expect(r.snap.limiter.on).toBe(true);
    expect(r.snap.limiter.gain).toBe(6);
    expect(r.snap.limiter.ceiling).toBe(-1);
    expect(r.snap.comp.on).toBe(true);
    expect(r.snap.width.on).toBe(false);
  });

  it('zu viel Bass und dumpfe Höhen werden ausgeglichen', () => {
    const m = createMaster();
    let spec = refSpectrum({ f0: 30, f1: 120, db: 5 });
    spec = spec.map((v, i) => (specFreq(i) > 8000 ? v - 5 : v));
    const dev = spectrumDeviation(spec, { low: 0, high: 0 });
    expect(dev(40, 90)).toBeGreaterThan(3);
    const r = suggestMaster(m, { spectrum: spec, loudness: readout(), correlation: 0.9, masterDb: 0, style: { low: 0, high: 0 } });
    expect(r.snap.eq.bands[0].gain).toBeLessThan(-1);
    expect(r.snap.eq.bands[3].gain).toBeGreaterThan(1);
    expect(r.notes.some((n) => n.startsWith('LOW'))).toBe(true);
  });

  it('Stil eines Presets verschiebt die Referenz (Rap darf mehr Bass haben)', () => {
    const m = createMaster();
    const spec = refSpectrum({ f0: 30, f1: 140, db: 3 });
    const plain = suggestMaster(m, { spectrum: spec, loudness: readout(), correlation: 0.9, masterDb: 0, style: { low: 0, high: 0 } });
    const rap = suggestMaster(m, { spectrum: spec, loudness: readout(), correlation: 0.9, masterDb: 0, style: { low: 3, high: 0 } });
    expect(plain.snap.eq.bands[0].gain).toBeLessThan(0);
    expect(rap.snap.eq.bands[0].gain).toBe(0);
  });

  it('zu laut: erst Limiter-Gain zurück, dann Trim', () => {
    const m = createMaster();
    m.limiter.on = true;
    m.limiter.gain = 2;
    const r = suggestMaster(m, { spectrum: refSpectrum(), loudness: readout({ integrated: -8 }), correlation: 0.9, masterDb: 0, style: { low: 0, high: 0 } });
    expect(r.snap.limiter.gain).toBe(0);
    expect(r.snap.input.trim).toBe(-4);
  });

  it('geringe Korrelation: Stereo schmaler, Bass mono', () => {
    const r = suggestMaster(createMaster(), { spectrum: refSpectrum(), loudness: readout(), correlation: 0.1, masterDb: 0, style: { low: 0, high: 0 } });
    expect(r.snap.width.on).toBe(true);
    expect(r.snap.width.amount).toBe(90);
    expect(r.snap.width.bassMono).toBe(120);
  });

  it('Messung ignoriert Stille', () => {
    const a = new AssistMeter();
    a.add(refSpectrum(), readout({ momentary: -Infinity }));
    expect(a.count).toBe(0);
    a.add(refSpectrum(), readout({ correlation: 0.5 }));
    a.add(refSpectrum(), readout({ correlation: 0.7 }));
    expect(a.count).toBe(2);
    expect(a.correlation()).toBeCloseTo(0.6);
    expect(a.spectrum()![50]).toBeCloseTo(refSpectrum()[50], 4);
  });
});
