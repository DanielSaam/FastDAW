import { describe, expect, it } from 'vitest';
import {
  AUTOMATCH,
  VOL_MIN,
  audibleStatic,
  autoOn,
  automationEvents,
  clearRange,
  createAuto,
  fromNorm,
  insertPoint,
  normalizeAuto,
  thin,
  toNorm,
  valueAt,
  writePass,
} from '../src/automation';
import { History } from '../src/history';
import { type Project, createProject, createTrack, dbToGain, normalizeProject } from '../src/model';
import { faderDbToPos } from '../src/fader';

const P = (t: number, v: number) => ({ t, v });

describe('Automation: Linie auswerten', () => {
  it('leere Linie liefert den statischen Wert', () => {
    expect(valueAt([], 3, 'volume', -6)).toBe(-6);
  });

  it('vor dem ersten und nach dem letzten Punkt gilt dessen Wert', () => {
    const lane = [P(1, -10), P(2, 0)];
    expect(valueAt(lane, 0, 'volume', 5)).toBe(-10);
    expect(valueAt(lane, 9, 'volume', 5)).toBe(0);
  });

  it('Pan wird linear interpoliert', () => {
    expect(valueAt([P(0, -1), P(2, 1)], 0.5, 'pan', 0)).toBeCloseTo(-0.5);
  });

  it('Lautstärke ist in Fader-Position gerade (wie die Linie im Edit-Fenster)', () => {
    const lane = [P(0, 0), P(1, -30)];
    const mid = valueAt(lane, 0.5, 'volume', 0);
    expect(faderDbToPos(mid)).toBeCloseTo((faderDbToPos(0) + faderDbToPos(-30)) / 2, 6);
  });

  it('Mute springt und hält bis zum nächsten Punkt', () => {
    const lane = [P(0, 0), P(1, 1), P(2, 0)];
    expect(valueAt(lane, 0.99, 'mute', 0)).toBe(0);
    expect(valueAt(lane, 1, 'mute', 0)).toBe(1);
    expect(valueAt(lane, 1.5, 'mute', 0)).toBe(1);
    expect(valueAt(lane, 2.5, 'mute', 0)).toBe(0);
  });

  it('zwei Punkte zur selben Zeit sind ein Sprung', () => {
    const lane = [P(0, -1), P(1, -1), P(1, 1), P(2, 1)];
    expect(valueAt(lane, 0.999, 'pan', 0)).toBeCloseTo(-1);
    expect(valueAt(lane, 1, 'pan', 0)).toBe(1);
  });

  it('Werteraum hin und zurück', () => {
    for (const v of [-1, -0.5, 0, 0.25, 1]) expect(fromNorm('pan', toNorm('pan', v))).toBeCloseTo(v);
    expect(fromNorm('volume', 0)).toBe(VOL_MIN);
    expect(fromNorm('volume', toNorm('volume', 0))).toBeCloseTo(0, 1);
    expect(fromNorm('mute', toNorm('mute', 1))).toBe(1);
  });

  it('Punkt einfügen hält die Reihenfolge', () => {
    const lane = [P(0, 0), P(2, 0)];
    expect(insertPoint(lane, P(1, 0.5))).toBe(1);
    expect(lane.map((p) => p.t)).toEqual([0, 1, 2]);
  });
});

describe('Automation: Daten', () => {
  it('neue Spuren stehen auf READ ohne Linien', () => {
    const t = createTrack(0);
    expect(t.auto).toEqual(createAuto());
    expect(t.auto.mode).toBe('read');
    expect(autoOn(t, 'volume')).toBe(false);
  });

  it('alte Sessions bekommen Automation, kaputte Werte werden repariert', () => {
    const p = createProject();
    const raw = JSON.parse(JSON.stringify(p)) as Project;
    delete (raw.tracks[0] as Partial<typeof raw.tracks[0]>).auto;
    (raw.tracks[1] as unknown as { auto: unknown }).auto = { mode: 'bogus', volume: [{ t: 2, v: 99 }, { t: 1, v: -6 }, { t: 'x' }], pan: [{ t: -1, v: 3 }] };
    const n = normalizeProject(raw);
    expect(n.tracks[0].auto).toEqual(createAuto());
    expect(n.tracks[1].auto.mode).toBe('read');
    expect(n.tracks[1].auto.volume).toEqual([P(1, -6), P(2, 12)]);
    expect(n.tracks[1].auto.pan).toEqual([P(0, 1)]);
    expect(normalizeAuto(null).mute).toEqual([]);
  });

  it('OFF schaltet die Linie ab, eine leere Linie wirkt nie', () => {
    const t = createTrack(0);
    t.auto.volume = [P(0, -6)];
    expect(autoOn(t, 'volume')).toBe(true);
    t.auto.mode = 'off';
    expect(autoOn(t, 'volume')).toBe(false);
  });

  it('mit Mute-Automation zählt die Mute-Taste nicht für den Export', () => {
    const p = createProject();
    const t = p.tracks[0];
    t.mute = true;
    expect(audibleStatic(p, t)).toBe(false);
    t.auto.mute = [P(0, 0), P(4, 1)];
    expect(audibleStatic(p, t)).toBe(true);
    p.tracks[1].solo = true;
    expect(audibleStatic(p, t)).toBe(false);
  });

  it('Automation ist rücknehmbar (Undo)', () => {
    let p = createProject();
    const h = new History(p);
    p.tracks[0].auto.volume.push(P(1, -12));
    h.commit(p);
    p.tracks[0].auto.mode = 'latch';
    h.commit(p);
    p = h.undo(p)!;
    expect(p.tracks[0].auto.mode).toBe('read');
    p = h.undo(p)!;
    expect(p.tracks[0].auto.volume).toEqual([]);
  });

  it('Bereich leeren', () => {
    expect(clearRange([P(0, 0), P(1, 1), P(2, 0), P(3, 1)], 0.5, 2)).toEqual([P(0, 0), P(3, 1)]);
  });
});

describe('Automation: Schreiben', () => {
  it('Ausdünnen lässt eine gerade Fahrt auf zwei Punkte schrumpfen', () => {
    const pts = Array.from({ length: 50 }, (_, i) => P(i / 10, -1 + (2 * i) / 49));
    const out = thin(pts, 'pan');
    expect(out).toEqual([pts[0], pts[49]]);
  });

  it('Ausdünnen behält Knicke', () => {
    const pts = [P(0, 0), P(1, 1), P(2, 0)];
    expect(thin(pts, 'pan')).toHaveLength(3);
  });

  it('Mute behält nur die Wechsel', () => {
    expect(thin([P(0, 0), P(1, 0), P(2, 1), P(3, 1), P(4, 0)], 'mute')).toEqual([P(0, 0), P(2, 1), P(4, 0)]);
  });

  it('erste Fahrt in eine leere Linie: davor statisch, danach zurück zum statischen Wert', () => {
    const out = writePass([], [P(2, -6), P(3, -12)], 4, 'volume', 0);
    expect(out[0]).toEqual(P(0, 0));
    expect(valueAt(out, 1, 'volume', 0)).toBeCloseTo(-3, 0);
    expect(valueAt(out, 3, 'volume', 0)).toBeCloseTo(-12);
    expect(valueAt(out, 4, 'volume', 0)).toBeCloseTo(-12);
    expect(valueAt(out, 4 + AUTOMATCH, 'volume', 0)).toBe(0);
    expect(valueAt(out, 10, 'volume', 0)).toBe(0);
  });

  it('TOUCH ersetzt nur den berührten Bereich und gleitet zur alten Linie zurück', () => {
    const lane = [P(0, -0.5), P(10, 0.5)];
    const out = writePass(lane, [P(4, -0.1), P(5, 1)], 5, 'pan', 0);
    // Vorher unverändert
    expect(valueAt(out, 2, 'pan', 0)).toBeCloseTo(valueAt(lane, 2, 'pan', 0));
    // Bereich der Fahrt
    expect(valueAt(out, 5, 'pan', 0)).toBe(1);
    // Nach dem Zurückgleiten wieder die alte Linie
    expect(valueAt(out, 5 + AUTOMATCH, 'pan', 0)).toBeCloseTo(valueAt(lane, 5 + AUTOMATCH, 'pan', 0));
    expect(valueAt(out, 8, 'pan', 0)).toBeCloseTo(valueAt(lane, 8, 'pan', 0));
    expect(out[out.length - 1]).toEqual(P(10, 0.5));
  });

  it('LATCH hält den letzten Wert bis zum Ende der Fahrt', () => {
    const out = writePass([P(0, 0)], [P(1, 0), P(1.5, -1)], 6, 'pan', 0);
    expect(valueAt(out, 5.9, 'pan', 0)).toBe(-1);
    expect(valueAt(out, 6 + AUTOMATCH + 0.01, 'pan', 0)).toBe(0);
  });

  it('Mute springt nach der Fahrt sofort zurück', () => {
    const out = writePass([P(0, 0)], [P(1, 0), P(2, 1)], 3, 'mute', 0);
    expect(valueAt(out, 2.5, 'mute', 0)).toBe(1);
    expect(valueAt(out, 3, 'mute', 0)).toBe(0);
  });

  it('alte Punkte im Bereich der Fahrt verschwinden', () => {
    const lane = [P(0, 0), P(1, 0.3), P(2, -0.3), P(3, 0)];
    const out = writePass(lane, [P(0.5, 0.2), P(2.5, 0.2)], 2.5, 'pan', 0);
    expect(out.some((p) => p.t === 1 || p.t === 2)).toBe(false);
  });
});

describe('Automation: Planung für Web Audio', () => {
  it('beginnt mit dem Wert am Segmentanfang und rampt zu jedem Punkt', () => {
    const ev = automationEvents([P(1, -1), P(3, 1)], 'pan', 2, Infinity);
    expect(ev[0]).toEqual({ t: 2, v: 0, ramp: false });
    expect(ev[1]).toEqual({ t: 3, v: 1, ramp: true });
    expect(ev).toHaveLength(2);
  });

  it('endliches Segment (Loop) endet mit dem Wert am Ende', () => {
    const ev = automationEvents([P(0, -1), P(4, 1)], 'pan', 0, 2);
    expect(ev[ev.length - 1].t).toBe(2);
    expect(ev[ev.length - 1].v).toBeCloseTo(0);
  });

  it('Volume in Gain, Rampen fein zerlegt, Werte treffen die Linie', () => {
    const lane = [P(0, 0), P(1, -40)];
    const ev = automationEvents(lane, 'volume', 0, Infinity);
    expect(ev[0].v).toBeCloseTo(1);
    expect(ev.length).toBeGreaterThan(10);
    for (const e of ev) expect(e.v).toBeCloseTo(dbToGain(valueAt(lane, e.t, 'volume', 0)), 6);
    expect(ev[ev.length - 1]).toEqual({ t: 1, v: dbToGain(-40), ramp: true });
  });

  it('ganz unten heißt Stille', () => {
    expect(automationEvents([P(0, VOL_MIN)], 'volume', 0, Infinity)[0].v).toBe(0);
  });

  it('Mute schaltet mit kurzer Blende genau am Punkt', () => {
    const ev = automationEvents([P(0, 0), P(1, 1)], 'mute', 0, Infinity);
    expect(ev[0]).toEqual({ t: 0, v: 1, ramp: false });
    expect(ev[1].t).toBeCloseTo(0.996);
    expect(ev[1]).toMatchObject({ v: 1, ramp: false });
    expect(ev[2]).toEqual({ t: 1, v: 0, ramp: true });
  });

  it('Punkte vor dem Segment zählen nur über den Startwert', () => {
    const ev = automationEvents([P(0, -1), P(1, 1), P(5, -1)], 'pan', 3, Infinity);
    expect(ev[0].v).toBeCloseTo(0);
    expect(ev.slice(1).map((e) => e.t)).toEqual([5]);
  });
});
