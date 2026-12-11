import { describe, expect, it } from 'vitest';
import {
  FX_REGISTRY,
  MAX_FX,
  activeUnits,
  clampParam,
  createPluginUnit,
  createUnit,
  formatParam,
  fxDef,
  moveUnit,
  normalizeRack,
  paramFromNorm,
  paramToNorm,
  unitShort,
} from '../src/fx/registry';
import { CURVE_POINTS, HEADROOM, makeCurve, tapeShape, tubeShape } from '../src/fx/shaper';
import { TAPE_SPEEDS } from '../src/fx/tape';
import { createProject, normalizeProject, type Project } from '../src/model';

describe('FX-Auswahl nach Kategorien', () => {
  it('jeder Effekt steht in genau einer Spalte, keine Spalte ist leer', async () => {
    const { FX_CATEGORIES, fxByCategory } = await import('../src/fx/registry');
    const listed = FX_CATEGORIES.flatMap((c) => fxByCategory(c.id).map((d) => d.type));
    // Fremde Plugins haben eine eigene Spalte (nur in der Desktop-App, aus der Plugin-Suche)
    expect(listed.sort()).toEqual(FX_REGISTRY.filter((d) => d.category !== 'plugin').map((d) => d.type).sort());
    for (const c of FX_CATEGORIES) expect(fxByCategory(c.id).length).toBeGreaterThan(0);
  });
});

describe('FX-Registry', () => {
  it('jeder Effekt hat einen eindeutigen Typ und gültige Regler', () => {
    const types = FX_REGISTRY.map((d) => d.type);
    expect(new Set(types).size).toBe(types.length);
    for (const d of FX_REGISTRY) {
      expect(fxDef(d.type)).toBe(d);
      const ids = d.params.map((p) => p.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const p of d.params) {
        expect(p.min).toBeLessThan(p.max);
        expect(p.def).toBeGreaterThanOrEqual(p.min);
        expect(p.def).toBeLessThanOrEqual(p.max);
        if (p.log) expect(p.min).toBeGreaterThan(0);
        if (p.options) expect(p.options.length).toBe(p.max - p.min + 1);
      }
    }
  });

  it('neues Modul ist eingeschaltet und steht auf Grundstellung', () => {
    const u = createUnit('tape');
    expect(u.on).toBe(true);
    expect(u.params).toEqual({ drive: 6, output: 0, speed: 1 });
    expect(createUnit('tape').id).not.toBe(u.id);
    expect(() => createUnit('gibtsnicht')).toThrow();
  });

  it('Knopfweg und Werte passen zusammen, auch logarithmisch', () => {
    for (const d of FX_REGISTRY) {
      for (const p of d.params) {
        if (p.options) continue;
        expect(paramFromNorm(p, 0)).toBeCloseTo(p.min, 6);
        expect(paramFromNorm(p, 1)).toBeCloseTo(p.max, 6);
        expect(paramFromNorm(p, paramToNorm(p, p.def))).toBeCloseTo(p.def, 1);
      }
    }
    const tone = fxDef('tube')!.params.find((p) => p.id === 'tone')!;
    // Mitte eines 2–20-kHz-Log-Knopfs liegt bei ~6,3 kHz, nicht bei 11 kHz
    expect(paramFromNorm(tone, 0.5)).toBeGreaterThan(6000);
    expect(paramFromNorm(tone, 0.5)).toBeLessThan(6700);
  });

  it('Raster und Grenzen', () => {
    const drive = fxDef('tape')!.params[0];
    expect(clampParam(drive, 99)).toBe(24);
    expect(clampParam(drive, 3.14159)).toBe(3.1);
    const speed = fxDef('tape')!.params.find((p) => p.id === 'speed')!;
    expect(clampParam(speed, 1.7)).toBe(2);
    expect(clampParam(speed, -3)).toBe(0);
  });

  it('Beschriftung', () => {
    const [drive, , speed] = fxDef('tape')!.params;
    expect(formatParam(drive, 6)).toBe('+6.0 dB');
    expect(formatParam(speed, 0)).toBe('7.5');
    const [, tone, mix] = fxDef('tube')!.params;
    expect(formatParam(tone, 20000)).toBe('20.0 kHz');
    expect(formatParam(tone, 2500)).toBe('2.50 kHz');
    expect(formatParam(mix, 50)).toBe('50 %');
  });
});

describe('Rack einer Spur', () => {
  it('normalizeRack: unbekannte Effekte fallen weg, Werte werden repariert', () => {
    const rack = normalizeRack([
      { id: 'a', type: 'tape', on: false, params: { drive: 99, speed: 'x' } },
      { id: 'b', type: 'zukunftseffekt', on: true, params: {} },
      { id: 'a', type: 'tube' },
      null,
    ]);
    expect(rack.map((u) => u.type)).toEqual(['tape', 'tube']);
    expect(rack[0]).toMatchObject({ id: 'a', on: false, params: { drive: 24, output: 0, speed: 1 } });
    // doppelte id bekommt eine neue, fehlendes on = eingeschaltet
    expect(rack[1].id).not.toBe('a');
    expect(rack[1].on).toBe(true);
    expect(normalizeRack(undefined)).toEqual([]);
    expect(normalizeRack('kaputt')).toEqual([]);
  });

  it('Plugin-Module: Verweis und Zustand bleiben erhalten, kaputte fallen weg', () => {
    const ref = { format: 'vst3' as const, path: 'C:/VST3/Comp.vst3', id: '0123456789ABCDEF0123456789ABCDEF', name: 'Comp', vendor: 'ACME' };
    const u = createPluginUnit(ref);
    expect(u).toMatchObject({ type: 'plugin', on: true, params: {}, plugin: ref });
    expect(unitShort(u)).toBe('Comp');
    const rack = normalizeRack([
      { ...u, plugin: { ...ref, state: 'QUJD' } },
      { id: 'x', type: 'plugin', on: true, params: {}, plugin: { format: 'au', path: 'a', id: 'b' } },
      { id: 'y', type: 'plugin', on: true, params: {} },
      { id: 'z', type: 'plugin', on: false, params: {}, plugin: { format: 'clap', path: '/clap/a.clap', id: 'com.a' } },
    ]);
    expect(rack).toHaveLength(2);
    expect(rack[0].plugin).toEqual({ ...ref, state: 'QUJD' });
    expect(rack[1]).toMatchObject({ on: false, plugin: { format: 'clap', name: 'Plugin', vendor: '' } });
    expect(rack[1].plugin!.state).toBeUndefined();
  });

  it('höchstens MAX_FX Module', () => {
    const many = Array.from({ length: MAX_FX + 3 }, () => createUnit('tube'));
    expect(normalizeRack(many)).toHaveLength(MAX_FX);
  });

  it('Module verschieben', () => {
    const rack = [createUnit('tape'), createUnit('tube'), createUnit('tape')];
    const [a, b, c] = rack.map((u) => u.id);
    expect(moveUnit(rack, a, -1)).toBe(false);
    expect(moveUnit(rack, a, 1)).toBe(true);
    expect(rack.map((u) => u.id)).toEqual([b, a, c]);
    expect(moveUnit(rack, c, -5)).toBe(true);
    expect(rack.map((u) => u.id)).toEqual([c, b, a]);
    expect(moveUnit(rack, 'nix', 1)).toBe(false);
  });

  it('aktive Module zählen', () => {
    const rack = [createUnit('tape'), createUnit('tube')];
    rack[1].on = false;
    expect(activeUnits(rack)).toBe(1);
  });

  it('neue Spuren haben ein leeres Rack, alte Sessions bekommen eins', () => {
    expect(createProject().tracks.every((t) => Array.isArray(t.fx) && t.fx.length === 0)).toBe(true);
    const old = createProject() as unknown as { tracks: Record<string, unknown>[] };
    for (const t of old.tracks) delete t.fx;
    const p = normalizeProject(old as unknown as Project);
    expect(p.tracks.every((t) => t.fx.length === 0)).toBe(true);
  });

  it('Rack übersteht Speichern als JSON (Session und Backup)', () => {
    const p = createProject();
    p.tracks[0].fx = [createUnit('tape'), { ...createUnit('tube'), on: false }];
    p.tracks[0].fx[0].params.speed = 2;
    const back = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(back.tracks[0].fx).toEqual(p.tracks[0].fx);
  });
});

describe('Sättigungskennlinien', () => {
  it('Steigung 1 um null: leise Signale bleiben unverändert', () => {
    for (const f of [tapeShape, tubeShape]) {
      expect(f(0)).toBeCloseTo(0, 9);
      expect((f(1e-4) - f(-1e-4)) / 2e-4).toBeCloseTo(1, 3);
    }
  });

  it('monoton steigend und begrenzt, Röhre asymmetrisch', () => {
    for (const f of [tapeShape, tubeShape]) {
      let prev = -Infinity;
      for (let u = -HEADROOM; u <= HEADROOM; u += 0.05) {
        const y = f(u);
        expect(y).toBeGreaterThanOrEqual(prev);
        expect(Math.abs(y)).toBeLessThan(1.5);
        prev = y;
      }
    }
    expect(Math.abs(tubeShape(-4))).toBeLessThan(Math.abs(tubeShape(4)));
  });

  it('Kurve für den WaveShaper deckt den Headroom ab', () => {
    const c = makeCurve(tapeShape);
    expect(c.length).toBe(CURVE_POINTS);
    expect(c[(CURVE_POINTS - 1) / 2]).toBeCloseTo(0, 6);
    expect(c[CURVE_POINTS - 1]).toBeCloseTo(tapeShape(HEADROOM), 5);
  });

  it('Bandgeschwindigkeit: schneller = höhere Kopfresonanz, mehr Höhen', () => {
    for (let i = 1; i < TAPE_SPEEDS.length; i++) {
      expect(TAPE_SPEEDS[i].bumpHz).toBeGreaterThan(TAPE_SPEEDS[i - 1].bumpHz);
      expect(TAPE_SPEEDS[i].hfHz).toBeGreaterThan(TAPE_SPEEDS[i - 1].hfHz);
    }
  });
});
