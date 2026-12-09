import { describe, expect, it } from 'vitest';
import {
  COMP_PARAMS,
  type CompParamId,
  autoMakeupDb,
  compCurveDb,
  compNodeSettings,
  createComp,
  formatParam,
  grLeds,
  normalizeComp,
  paramFromNorm,
  paramToNorm,
} from '../src/comp';
import { createProject, normalizeProject, type Project } from '../src/model';

describe('Kanal-Kompressor', () => {
  it('neuer Kompressor ist überbrückt und liegt hinter dem EQ', () => {
    const c = createComp();
    expect(c.on).toBe(false);
    expect(c.preEq).toBe(false);
    expect(createProject().tracks.every((t) => t.comp.on === false)).toBe(true);
  });

  it('Kennlinie: unter der Schwelle linear, darüber mit Ratio', () => {
    const c = { threshold: -20, ratio: 4 };
    expect(compCurveDb(c, -40)).toBeCloseTo(-40, 5);
    expect(compCurveDb(c, 0)).toBeCloseTo(-15, 5);
    // Weiches Knie: stetig und nie über dem Eingang
    for (let db = -30; db <= 0; db += 0.25) {
      expect(compCurveDb(c, db)).toBeLessThanOrEqual(db + 1e-9);
      expect(Math.abs(compCurveDb(c, db + 0.25) - compCurveDb(c, db))).toBeLessThan(0.26);
    }
    expect(compCurveDb({ threshold: -20, ratio: 1 }, -5)).toBeCloseTo(-5, 5);
  });

  it('Auto-Make-up wie in der Web-Audio-Spezifikation (Exponent 0,6)', () => {
    expect(autoMakeupDb({ threshold: -20, ratio: 4 })).toBeCloseTo(9, 5);
    expect(autoMakeupDb({ threshold: 0, ratio: 4 })).toBeLessThan(0.5);
  });

  it('übersetzt ms in Sekunden und dB in linearen Make-up-Gain', () => {
    const s = compNodeSettings({ ...createComp(), attack: 10, release: 250, makeup: 6 });
    expect(s.attack).toBeCloseTo(0.01);
    expect(s.release).toBeCloseTo(0.25);
    expect(s.makeupGain).toBeCloseTo(1.995, 2);
    // DynamicsCompressorNode erlaubt Zeiten nur bis 1 s
    expect(COMP_PARAMS.release.max).toBeLessThanOrEqual(1000);
    expect(COMP_PARAMS.attack.max).toBeLessThanOrEqual(1000);
  });

  it('Knöpfe: Norm-Wert hin und zurück landet beim Wert', () => {
    for (const id of Object.keys(COMP_PARAMS) as CompParamId[]) {
      const p = COMP_PARAMS[id];
      expect(paramFromNorm(id, 0)).toBeCloseTo(p.min, 1);
      expect(paramFromNorm(id, 1)).toBeCloseTo(p.max, 1);
      const v = paramFromNorm(id, paramToNorm(id, p.def));
      expect(Math.abs(v - p.def) / Math.max(1, Math.abs(p.def))).toBeLessThan(0.02);
    }
    expect(formatParam('ratio', 4)).toBe('4.0:1');
    expect(formatParam('ratio', 20)).toBe('20:1');
    expect(formatParam('release', 1000)).toBe('1.00 s');
    expect(formatParam('makeup', 3)).toBe('+3.0 dB');
  });

  it('GR-LEDs zählen die erreichten Stufen', () => {
    expect(grLeds(0)).toBe(0);
    expect(grLeds(1)).toBe(1);
    expect(grLeds(5)).toBe(4);
    expect(grLeds(30)).toBe(9);
  });

  it('repariert gespeicherte Daten und ergänzt alte Sessions', () => {
    const c = normalizeComp({ on: true, preEq: 'ja', ratio: 99, threshold: Number.NaN, attack: -3 });
    expect(c.on).toBe(true);
    expect(c.preEq).toBe(false);
    expect(c.ratio).toBe(COMP_PARAMS.ratio.max);
    expect(c.threshold).toBe(COMP_PARAMS.threshold.def);
    expect(c.attack).toBe(COMP_PARAMS.attack.min);

    const old = createProject() as Project;
    for (const t of old.tracks) delete (t as Partial<typeof t>).comp;
    const p = normalizeProject(old);
    expect(p.tracks.every((t) => t.comp && t.comp.on === false)).toBe(true);
  });
});
