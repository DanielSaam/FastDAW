import { describe, expect, it } from 'vitest';
import { BRIT, NASH, convertEq, createEq, eqFilters, eqResponseDb, filterActive, isEqFlat, normalizeEq, proportionalQ } from '../src/eq';
import { createProject, normalizeProject } from '../src/model';
import { History } from '../src/history';

const at = (eq: ReturnType<typeof createEq>, f: number) => eqResponseDb(eq, [f])[0];
const idx = (id: string) => NASH.bands.findIndex((b) => b.id === id);

describe('Amerikanischer 32er-EQ (nash)', () => {
  it('neu ist er neutral, Tiefpass aus', () => {
    const eq = createEq('nash');
    expect(eq.lpf).toBe(0);
    expect(isEqFlat(eq)).toBe(true);
    for (const db of eqResponseDb(eq, [20, 100, 1000, 10000, 20000])) expect(Math.abs(db)).toBeLessThan(0.01);
    expect(eqFilters(eq).filter((s) => filterActive(eq, s))).toHaveLength(0);
  });

  it('Mitten haben proportionales Q: kleine Anhebung breit, große schmal', () => {
    const b = NASH.bands[idx('lmid')];
    expect(proportionalQ(b, 2)).toBeLessThan(proportionalQ(b, 12));
    const eq = createEq('nash');
    const m = eq.bands[idx('lmid')];
    m.freq = 1000;
    m.gain = 3;
    expect(at(eq, 1000)).toBeCloseTo(3, 1);
    // Eine Oktave daneben: bei +3 dB bleibt anteilig mehr übrig als bei +12 dB
    const smallRatio = at(eq, 2000) / 3;
    m.gain = 12;
    expect(at(eq, 1000)).toBeCloseTo(12, 1);
    expect(at(eq, 2000) / 12).toBeLessThan(smallRatio);
  });

  it('Tiefpass dämpft oberhalb der Eckfrequenz mit 12 dB/Oktave und kommt zuletzt', () => {
    const eq = createEq('nash');
    eq.lpf = 5000;
    expect(at(eq, 5000)).toBeCloseTo(-3, 0);
    expect(at(eq, 20000)).toBeLessThan(-20);
    expect(at(eq, 500)).toBeGreaterThan(-0.1);
    expect(isEqFlat(eq)).toBe(false);
    const f = eqFilters(eq);
    expect(f[0].type).toBe('highpass');
    expect(f[f.length - 1].type).toBe('lowpass');
  });

  it('britischer EQ hat weiterhin keinen Tiefpass', () => {
    const eq = normalizeEq({ model: 'brit', lpf: 3000 });
    expect(eq.lpf).toBe(0);
    expect(eqFilters(eq).some((f) => f.type === 'lowpass')).toBe(false);
    expect(eqFilters(eq)).toHaveLength(BRIT.bands.length + 1);
  });

  it('Modellwechsel übernimmt Bänder, holt sie in den neuen Bereich und behält EQ IN', () => {
    const brit = createEq('brit');
    brit.on = false;
    brit.hpf = 120;
    brit.bands[0].gain = 4;
    brit.bands[0].bell = true;
    brit.bands[1].q = 2.5;
    brit.bands[3].freq = 16000;
    brit.bands[3].gain = -3;
    const nash = convertEq(brit, 'nash');
    expect(nash.model).toBe('nash');
    expect(nash.on).toBe(false);
    expect(nash.hpf).toBe(120);
    expect(nash.lpf).toBe(0);
    expect(nash.bands[0]).toMatchObject({ gain: 4, bell: true });
    expect(nash.bands[3]).toMatchObject({ freq: 13000, gain: -3 });

    nash.lpf = 8000;
    nash.hpf = 800;
    const back = convertEq(nash, 'brit');
    expect(back.lpf).toBe(0);
    expect(back.hpf).toBe(350);
    // Q kommt aus einem Modell ohne Q-Knopf: Grundwert
    expect(back.bands[1].q).toBe(BRIT.bands[1].q!.def);
    expect(normalizeEq(back)).toEqual(back);
  });

  it('wird gespeichert, geladen und ist rückgängig machbar', () => {
    const p = createProject();
    const h = new History(p);
    p.tracks[0].eq = convertEq(p.tracks[0].eq, 'nash');
    p.tracks[0].eq.lpf = 9000;
    expect(h.commit(p)).toBe(true);
    const loaded = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(loaded.tracks[0].eq.model).toBe('nash');
    expect(loaded.tracks[0].eq.lpf).toBe(9000);
    const undone = h.undo(p);
    expect(undone?.tracks[0].eq.model).toBe('brit');
  });
});
