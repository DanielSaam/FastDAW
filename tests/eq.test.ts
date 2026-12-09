import { describe, expect, it } from 'vitest';
import { BRIT, createEq, eqFilters, eqResponseDb, fromNorm, isEqFlat, normalizeEq, toNorm } from '../src/eq';
import { createProject, normalizeProject, type Project } from '../src/model';

const at = (eq: ReturnType<typeof createEq>, f: number) => eqResponseDb(eq, [f])[0];
const idx = (id: string) => BRIT.bands.findIndex((b) => b.id === id);

describe('Kanal-EQ', () => {
  it('neuer EQ ist eingeschaltet und klanglich neutral', () => {
    const eq = createEq();
    expect(eq.on).toBe(true);
    expect(isEqFlat(eq)).toBe(true);
    const freqs = [20, 50, 100, 1000, 5000, 15000, 20000];
    for (const db of eqResponseDb(eq, freqs)) expect(Math.abs(db)).toBeLessThan(0.01);
  });

  it('Mittenband hebt bei seiner Frequenz genau um den eingestellten Wert an', () => {
    const eq = createEq();
    const b = eq.bands[idx('lmf')];
    b.freq = 800;
    b.gain = 9;
    b.q = 1.5;
    expect(at(eq, 800)).toBeCloseTo(9, 1);
    expect(at(eq, 8000)).toBeLessThan(0.5);
    // Höhere Güte = schmaleres Band
    const wide = at(eq, 1600);
    b.q = 3;
    expect(at(eq, 1600)).toBeLessThan(wide);
  });

  it('Shelves erreichen den vollen Gain am Rand, BELL macht daraus eine Glocke', () => {
    const eq = createEq();
    const hf = eq.bands[idx('hf')];
    hf.gain = -6;
    hf.freq = 3000;
    expect(at(eq, 18000)).toBeCloseTo(-6, 0);
    expect(at(eq, 100)).toBeGreaterThan(-0.2);
    hf.bell = true;
    expect(at(eq, 3000)).toBeCloseTo(-6, 1);
    expect(at(eq, 18000)).toBeGreaterThan(-3);
  });

  it('Hochpass dämpft unterhalb der Eckfrequenz mit 12 dB/Oktave', () => {
    const eq = createEq();
    eq.hpf = 200;
    expect(at(eq, 200)).toBeCloseTo(-3, 0);
    expect(at(eq, 50)).toBeLessThan(-22);
    expect(at(eq, 2000)).toBeGreaterThan(-0.1);
    expect(isEqFlat(eq)).toBe(false);
  });

  it('EQ IN aus überbrückt alles', () => {
    const eq = createEq();
    eq.hpf = 300;
    eq.bands[0].gain = 12;
    eq.on = false;
    expect(isEqFlat(eq)).toBe(true);
    expect(at(eq, 50)).toBe(0);
  });

  it('Filter-Reihenfolge: Hochpass, dann Bänder von tief nach hoch', () => {
    const eq = createEq();
    eq.bands[idx('lf')].bell = true;
    expect(eqFilters(eq).map((f) => f.type)).toEqual(['highpass', 'peaking', 'peaking', 'peaking', 'highshelf']);
  });

  it('normalizeEq repariert alte und kaputte Daten', () => {
    expect(normalizeEq(undefined)).toEqual(createEq());
    const eq = normalizeEq({ on: false, hpf: 5000, bands: [{ gain: 99, freq: 'x' }, null, { q: 0.01 }], model: 'gibtsnicht' });
    expect(eq.model).toBe('brit');
    expect(eq.on).toBe(false);
    expect(eq.hpf).toBe(350);
    expect(eq.bands[0].gain).toBe(15);
    expect(eq.bands[0].freq).toBe(100);
    expect(eq.bands[2].q).toBe(0.5);
    expect(eq.bands).toHaveLength(BRIT.bands.length);
  });

  it('alte Sessions ohne EQ bekommen beim Laden einen neutralen EQ', () => {
    const p = createProject();
    const old = JSON.parse(JSON.stringify(p)) as Project;
    for (const t of old.tracks) delete (t as Partial<typeof t>).eq;
    const loaded = normalizeProject(old);
    for (const t of loaded.tracks) expect(t.eq).toEqual(createEq());
  });

  it('Knopf-Kennlinien sind umkehrbar', () => {
    const r = { min: 30, max: 450 };
    for (const v of [30, 100, 200, 450]) expect(fromNorm(toNorm(v, r, true), r, true)).toBeCloseTo(v, 6);
    expect(toNorm(0, { min: -15, max: 15 }, false)).toBe(0.5);
  });
});
