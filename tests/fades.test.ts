import { describe, expect, it } from 'vitest';
import {
  clampGainDb,
  clipFades,
  crossfadeRoom,
  fadeCurve,
  fadeEnvelope,
  fadeGainAt,
  neighbor,
  nextShape,
  normalizeClipFades,
  setCrossfade,
  trackFades,
} from '../src/fades';
import { replaceRange, splitClip } from '../src/clips';
import { type Clip, createProject, normalizeProject } from '../src/model';

const clip = (id: string, start: number, duration: number, extra: Partial<Clip> = {}): Clip => ({
  id,
  bufferId: 'b-' + id,
  name: id,
  start,
  offset: 0,
  duration,
  ...extra,
});

describe('fadeCurve', () => {
  it('läuft bei allen Kurven von 0 nach 1', () => {
    for (const s of ['lin', 'eqp', 's'] as const) {
      expect(fadeCurve(s, 0)).toBeCloseTo(0);
      expect(fadeCurve(s, 1)).toBeCloseTo(1);
    }
  });

  it('Equal Power hält im Crossfade die Leistung konstant, linear die Spannung', () => {
    for (const x of [0.1, 0.3, 0.5, 0.8]) {
      expect(fadeCurve('eqp', x) ** 2 + fadeCurve('eqp', 1 - x) ** 2).toBeCloseTo(1);
      expect(fadeCurve('lin', x) + fadeCurve('lin', 1 - x)).toBeCloseTo(1);
      expect(fadeCurve('s', x) + fadeCurve('s', 1 - x)).toBeCloseTo(1);
    }
    expect(fadeCurve('eqp', 0.5)).toBeCloseTo(Math.SQRT1_2);
  });

  it('wechselt reihum die Kurven', () => {
    expect(nextShape('lin')).toBe('eqp');
    expect(nextShape('eqp')).toBe('s');
    expect(nextShape('s')).toBe('lin');
  });
});

describe('Fades eines Clips', () => {
  it('Fade-In und Fade-Out passen zusammen immer in den Clip', () => {
    const f = clipFades(clip('a', 0, 1, { fadeIn: 1, fadeOut: 1 }));
    expect(f.fadeIn + f.fadeOut).toBeCloseTo(1);
  });

  it('Hüllkurve: still am Rand, voll in der Mitte', () => {
    const c = clip('a', 0, 4, { fadeIn: 1, fadeOut: 2 });
    const f = clipFades(c);
    expect(fadeGainAt(f, 4, 0)).toBe(0);
    expect(fadeGainAt(f, 4, 0.5)).toBeCloseTo(0.5);
    expect(fadeGainAt(f, 4, 1.5)).toBe(1);
    expect(fadeGainAt(f, 4, 3)).toBeCloseTo(0.5);
    expect(fadeGainAt(f, 4, 4)).toBeCloseTo(0);
  });

  it('plant nur die Kurvenstücke, die ins Wiedergabefenster fallen', () => {
    const f = clipFades(clip('a', 0, 4, { fadeIn: 1, fadeOut: 1 }));
    const full = fadeEnvelope(f, 4, 0, 4);
    expect(full.initial).toBe(0);
    expect(full.steps.map((s) => [s.at, s.dur])).toEqual([[0, 1], [3, 1]]);
    // Ab der Mitte des Fade-Ins gestartet
    const mid = fadeEnvelope(f, 4, 0.5, 3.5);
    expect(mid.initial).toBeCloseTo(0.5);
    expect(mid.steps[0].at).toBe(0);
    expect(mid.steps[0].dur).toBeCloseTo(0.5);
    expect(mid.steps[0].values[0]).toBeCloseTo(0.5);
    expect(mid.steps[1].at).toBeCloseTo(2.5);
    // Fenster ohne Fades: nur der Anfangswert
    expect(fadeEnvelope(f, 4, 1.5, 1).steps).toEqual([]);
  });

  it('Kurvenstücke überlappen sich nie', () => {
    const f = clipFades(clip('a', 0, 1, { fadeIn: 0.7, fadeOut: 0.7 }));
    const env = fadeEnvelope(f, 1, 0, 1);
    expect(env.steps).toHaveLength(2);
    expect(env.steps[0].at + env.steps[0].dur).toBeLessThanOrEqual(env.steps[1].at + 1e-9);
  });
});

describe('Crossfades', () => {
  it('Überlappung wird automatisch zum Crossfade', () => {
    const a = clip('a', 0, 2);
    const b = clip('b', 1.5, 2);
    const f = trackFades([a, b]);
    expect(f.get('a')!.fadeOut).toBeCloseTo(0.5);
    expect(f.get('b')!.fadeIn).toBeCloseTo(0.5);
    expect(f.get('b')!.inShape).toBe('eqp');
    // In der Mitte des Crossfades: Equal Power, beide bei -3 dB
    expect(fadeGainAt(f.get('a')!, 2, 1.75)).toBeCloseTo(Math.SQRT1_2);
    expect(fadeGainAt(f.get('b')!, 2, 0.25)).toBeCloseTo(Math.SQRT1_2);
  });

  it('ein ganz verdeckter Clip ist kein Crossfade', () => {
    const f = trackFades([clip('a', 0, 4), clip('b', 1, 1)]);
    expect(f.get('a')!.fadeOut).toBe(0);
    expect(f.get('b')!.fadeIn).toBe(0);
  });

  it('findet den anstoßenden Nachbarn', () => {
    const a = clip('a', 0, 2), b = clip('b', 2, 2), c = clip('c', 6, 1);
    expect(neighbor([a, b, c], a, 'out')).toBe(b);
    expect(neighbor([a, b, c], b, 'in')).toBe(a);
    expect(neighbor([a, b, c], b, 'out')).toBeUndefined();
    expect(neighbor([a, b, c], c, 'in')).toBeUndefined();
  });

  it('setzt den Crossfade zentriert auf die Schnittstelle und nutzt das Material dahinter', () => {
    // Beide Clips aus längeren Aufnahmen, Schnitt bei 2 s
    const a = clip('a', 0, 2);
    const b = clip('b', 2, 2, { offset: 2 });
    const len = setCrossfade(a, b, 0.4, 10);
    expect(len).toBeCloseTo(0.4);
    expect(a.start + a.duration).toBeCloseTo(2.2);
    expect(b.start).toBeCloseTo(1.8);
    expect(b.offset).toBeCloseTo(1.8);
    expect(b.start + b.duration).toBeCloseTo(4);
    expect(a.fadeOut).toBeCloseTo(0.4);
    expect(b.fadeIn).toBeCloseTo(0.4);
    expect(a.fadeOutShape).toBe('eqp');
    // Das Audio des späteren Clips liegt weiter an derselben Stelle der Timeline
    expect(b.start - b.offset).toBeCloseTo(0);
  });

  it('weicht auf eine Seite aus, wenn auf der anderen kein Material ist', () => {
    // a endet am Ende seiner Aufnahme, b beginnt am Anfang seiner
    const a = clip('a', 0, 2);
    const b = clip('b', 2, 2, { offset: 0 });
    expect(setCrossfade(a, b, 0.4, 2)).toBe(0);
    expect(a.duration).toBeCloseTo(2);
    expect(b.start).toBeCloseTo(2);
    const b2 = clip('b', 2, 2, { offset: 1 });
    expect(setCrossfade(a, b2, 0.4, 2)).toBeCloseTo(0.4);
    expect(a.duration).toBeCloseTo(2);
    expect(b2.start).toBeCloseTo(1.6);
  });

  it('Länge 0 nimmt den Crossfade wieder zurück auf die Stoßkante', () => {
    const a = clip('a', 0, 2);
    const b = clip('b', 2, 2, { offset: 2 });
    setCrossfade(a, b, 0.4, 10);
    setCrossfade(a, b, 0, 10);
    expect(a.duration).toBeCloseTo(2);
    expect(b.start).toBeCloseTo(2);
    expect(b.offset).toBeCloseTo(2);
    expect(a.fadeOut).toBe(0);
  });
});

describe('Schneiden behält die richtigen Fades', () => {
  it('Separate: Fade-In bleibt links, Fade-Out rechts', () => {
    const c = clip('a', 0, 4, { fadeIn: 0.5, fadeOut: 0.5, fadeInShape: 's', gainDb: -3 });
    const [l, r] = splitClip(c, 2);
    expect(l.fadeIn).toBe(0.5);
    expect(l.fadeOut).toBeUndefined();
    expect(r.fadeIn).toBeUndefined();
    expect(r.fadeInShape).toBeUndefined();
    expect(r.fadeOut).toBe(0.5);
    expect(l.gainDb).toBe(-3);
    expect(r.gainDb).toBe(-3);
  });

  it('Überschreiben: angeschnittene Reste verlieren den Fade an der Schnittkante', () => {
    const [l, r] = replaceRange([clip('a', 0, 6, { fadeIn: 1, fadeOut: 1 })], 2, 4);
    expect(l).toMatchObject({ fadeIn: 1 });
    expect(l.fadeOut).toBeUndefined();
    expect(r).toMatchObject({ fadeOut: 1 });
    expect(r.fadeIn).toBeUndefined();
  });
});

describe('Clip-Gain und Speichern', () => {
  it('begrenzt den Clip-Gain auf -36 … +12 dB in 0,1-dB-Schritten', () => {
    expect(clampGainDb(20)).toBe(12);
    expect(clampGainDb(-99)).toBe(-36);
    expect(clampGainDb(1.234)).toBe(1.2);
    expect(clampGainDb(Number.NaN)).toBe(0);
  });

  it('alte Sessions ohne Fades laden unverändert, ungültige Werte fliegen raus', () => {
    const c = normalizeClipFades(clip('a', 0, 2, { fadeIn: -1, fadeOut: 5, fadeInShape: 'x' as never, gainDb: 99 }));
    expect(c.fadeIn).toBeUndefined();
    expect(c.fadeOut).toBe(2);
    expect('fadeInShape' in c).toBe(false);
    expect(c.gainDb).toBe(12);
    expect(normalizeClipFades(clip('b', 0, 1))).toEqual(clip('b', 0, 1));
  });

  it('normalizeProject übernimmt Fades und Gain der Clips', () => {
    const p = createProject();
    p.tracks[0].clips.push(clip('a', 0, 2, { fadeIn: 0.25, fadeOutShape: 's', gainDb: -6 }));
    const n = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(n.tracks[0].clips[0]).toMatchObject({ fadeIn: 0.25, fadeOutShape: 's', gainDb: -6 });
  });
});

describe('crossfadeRoom', () => {
  it('ist 0 bei Loops Stoß an Stoß ohne Überhang, sonst so groß wie das Material', () => {
    const a = clip('a', 0, 2);
    const b = clip('b', 2, 2);
    expect(crossfadeRoom(a, b, 2)).toBe(0);
    // a hat 0,5 s Material hinter seinem Ende
    expect(crossfadeRoom(a, b, 2.5)).toBeCloseTo(0.5, 6);
    // b beginnt 0,3 s in seiner Datei
    expect(crossfadeRoom(a, { ...b, offset: 0.3 }, 2)).toBeCloseTo(0.3, 6);
    // Ändert die Clips nicht
    expect(a.duration).toBe(2);
    expect(b.start).toBe(2);
  });
});
