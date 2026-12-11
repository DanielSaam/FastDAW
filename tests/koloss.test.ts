import { describe, expect, it } from 'vitest';
import { KolossEngine, renderKoloss } from '../src/midi/koloss/engine';
import { fromSimple, kolossDefaults, normalizeKoloss } from '../src/midi/koloss/params';
import { KOLOSS_CATEGORIES, KOLOSS_PRESETS, createKoloss, kolossPreset } from '../src/midi/koloss/presets';
import { FRAMES, LEVELS, getTable, levelFor } from '../src/midi/koloss/tables';
import { normalizeInstrument, synthPreset } from '../src/midi/instrument';
import { renderNotes } from '../src/midi/synth';
import { createInstrument } from '../src/midi/instrument';

const SR = 48000;
const rmsDb = (l: Float32Array, r: Float32Array, n = Math.min(l.length, SR)) => {
  let s = 0;
  for (let i = 0; i < n; i++) s += l[i] * l[i] + r[i] * r[i];
  return 20 * Math.log10(Math.sqrt(s / (2 * n)) + 1e-12);
};

describe('KOLOSS Wavetables', () => {
  it('sind bandbegrenzt: hohe Töne wählen Stufen mit weniger Harmonischen', () => {
    expect(levelFor(30, SR)).toBe(0);
    expect(levelFor(4000, SR)).toBeGreaterThan(levelFor(500, SR));
    expect(levelFor(20000, SR)).toBe(LEVELS - 1);
    const t = getTable(0);
    expect(t).toHaveLength(FRAMES);
    // Säge in der Mitte der ANALOG-Tabelle, normiert auf Spitze ~1
    const mid = t[(FRAMES - 1) / 2][0];
    const peak = mid.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.9);
    expect(peak).toBeLessThan(1.05);
  });
});

describe('KOLOSS Presets', () => {
  it('jede Kategorie hat Klänge, alle Namen sind eindeutig', () => {
    for (const c of KOLOSS_CATEGORIES) expect(KOLOSS_PRESETS.filter((p) => p.cat === c).length).toBeGreaterThanOrEqual(5);
    expect(new Set(KOLOSS_PRESETS.map((p) => p.name)).size).toBe(KOLOSS_PRESETS.length);
    expect(KOLOSS_PRESETS.length).toBeGreaterThanOrEqual(50);
  });

  it('alle Presets klingen, ohne NaN, ähnlich laut und ohne Übersteuerung', () => {
    for (const pr of KOLOSS_PRESETS) {
      const bass = pr.cat === 'BASS' || pr.p.mono;
      const notes = bass ? [{ p: 36, t: 0, d: 900, v: 100 }, { p: 43, t: 960, d: 900, v: 100 }] : [48, 55, 60, 64].map((p) => ({ p, t: 0, d: 1920, v: 100 }));
      const [l, r] = renderKoloss(notes, pr.p, 120, SR);
      let peak = 0, finite = true;
      for (let i = 0; i < l.length; i++) {
        if (!Number.isFinite(l[i]) || !Number.isFinite(r[i])) finite = false;
        peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
      }
      expect(finite, pr.name).toBe(true);
      expect(peak, pr.name).toBeLessThan(0.9);
      const db = rmsDb(l, r);
      expect(db, pr.name).toBeGreaterThan(-31);
      expect(db, pr.name).toBeLessThan(-15);
    }
  }, 60_000);

  it('KLASSIK = Presets des kleinen Synths, etwa gleich laut', () => {
    for (const name of ['WARM SAW', 'SUB BASS', 'GLASS BELL']) {
      const notes = [{ p: 48, t: 0, d: 960, v: 100 }];
      const [l, r] = renderKoloss(notes, kolossPreset(name), 120, SR);
      const old = renderNotes(notes, createInstrument(name), 120, SR);
      const n = Math.min(SR, old.length, l.length);
      const dbOld = 20 * Math.log10(Math.sqrt(old.slice(0, n).reduce((s, v) => s + v * v, 0) / n));
      expect(Math.abs(rmsDb(l, r, n) - dbOld), name).toBeLessThan(4);
    }
  });

  it('neue Instrument-Spur: KOLOSS mit Standard-Preset; unbekannte Namen fallen darauf zurück', () => {
    const i = createKoloss();
    expect(i.kind).toBe('koloss');
    expect(i.koloss!.a.uni).toBeGreaterThan(1);
    expect(createKoloss('GIBT ES NICHT').preset).toBe(i.preset);
  });
});

describe('KOLOSS Parameter', () => {
  it('bereinigt Unsinn aus gespeicherten Sessions', () => {
    const k = normalizeKoloss({ a: { uni: 99, table: -3, pos: 'x' }, f1: { type: 'xx', cutoff: 1e9 }, mods: [{ src: 'lfo9', dst: 'aPos', amt: 7 }], level: 50 });
    expect(k.a.uni).toBe(8);
    expect(k.a.table).toBe(0);
    expect(k.a.pos).toBe(kolossDefaults().a.pos);
    expect(k.f1.type).toBe('lp24');
    expect(k.f1.cutoff).toBe(20000);
    expect(k.mods).toHaveLength(8);
    expect(k.mods[0]).toEqual({ src: 'none', dst: 'aPos', amt: 1 });
    expect(k.level).toBe(12);
  });

  it('Instrument behält den KOLOSS beim Speichern/Laden', () => {
    const i = normalizeInstrument(JSON.parse(JSON.stringify(createKoloss('E-PIANO'))))!;
    expect(i.kind).toBe('koloss');
    expect(i.koloss).toEqual(kolossPreset('E-PIANO'));
    // Kleiner Synth ohne KOLOSS-Daten bleibt, wie er war
    const s = normalizeInstrument({ kind: 'synth', synth: {} })!;
    expect(s.kind).toBe('synth');
    expect(s.koloss).toBeUndefined();
  });

  it('fromSimple übernimmt Wellenformen, Filter und Hüllkurve', () => {
    const k = fromSimple(synthPreset('ACID LINE'));
    expect(k.mono).toBe(true);
    expect(k.f1.reso).toBeCloseTo(0.82);
    expect(k.env1.r).toBeCloseTo(0.06);
    expect(k.b.on).toBe(false);
  });
});

describe('KOLOSS Engine', () => {
  const silentFx = (p: ReturnType<typeof kolossDefaults>) => {
    p.fx.reverb.on = false;
    return p;
  };

  it('Mono-Legato: überlappende Noten schlagen nicht neu an', () => {
    const p = silentFx(kolossDefaults());
    p.mono = true;
    p.poly = 1;
    const e = new KolossEngine(p, SR, 120);
    const L = new Float32Array(256), R = new Float32Array(256);
    e.noteOn(60, 1);
    e.render(L, R, 0, 256);
    e.noteOn(64, 1);
    e.render(L, R, 0, 256);
    expect(e.liveVoices).toBe(1);
  });

  it('Stimmenzahl begrenzt, älteste Stimme wird ersetzt', () => {
    const p = silentFx(kolossDefaults());
    p.poly = 3;
    const e = new KolossEngine(p, SR, 120);
    const L = new Float32Array(1024), R = new Float32Array(1024);
    for (const n of [60, 62, 64, 65, 67]) {
      e.noteOn(n, 1);
      e.render(L, R, 0, 1024);
    }
    expect(e.liveVoices).toBe(3);
  });

  it('Arpeggiator spielt gehaltene Akkorde im 1/16-Raster', () => {
    const p = silentFx(kolossDefaults());
    p.arp = { on: true, mode: 'up', rate: 13, oct: 1, gate: 0.5, swing: 0 };
    p.env1 = { a: 0.001, d: 0.05, s: 0, r: 0.01 };
    // Ein Akkord über einen Takt: 16 Anschläge bei 120 BPM = alle 125 ms
    const [l] = renderKoloss([60, 64, 67].map((n) => ({ p: n, t: 0, d: 3840, v: 100 })), p, 120, SR);
    const step = SR * 0.125;
    let onsets = 0;
    for (let s = 0; s < 16; s++) {
      const a = Math.round(s * step);
      let e = 0;
      for (let i = a; i < a + 400; i++) e = Math.max(e, Math.abs(l[i]));
      if (e > 0.01) onsets++;
    }
    expect(onsets).toBe(16);
  });

  it('Stereo: Unisono-Breite macht links und rechts verschieden', () => {
    const p = silentFx(kolossDefaults());
    p.a.uni = 5;
    p.a.spread = 1;
    const [l, r] = renderKoloss([{ p: 60, t: 0, d: 960, v: 100 }], p, 120, SR);
    let diff = 0;
    for (let i = 0; i < SR / 4; i++) diff += Math.abs(l[i] - r[i]);
    expect(diff).toBeGreaterThan(100);
  });

  it('Clip endet nach Ausklang und Effekt-Nachhall', () => {
    const p = kolossPreset('GLÄSERNE HALLE');
    const [l] = renderKoloss([{ p: 60, t: 0, d: 960, v: 100 }], p, 120, SR);
    expect(l.length / SR).toBeGreaterThan(2);
    expect(l.length / SR).toBeLessThan(16);
  });
});
