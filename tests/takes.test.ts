import { describe, expect, it } from 'vitest';
import { COMP_XFADE, type Take, compSegments, compTake, fromTake, loopPasses, mergeAdjacent, nextTakeNumber, normalizeTakes, segmentAt } from '../src/takes';
import { type Clip, createTrack, normalizeProject, createProject, trackBufferIds } from '../src/model';
import { History } from '../src/history';

const loop = { start: 4, end: 8 };
/** Drei Takes eines Loop-Laufs: ein Buffer, 2 s Vorlauf, Takes je 4 s */
const takes: Take[] = [0, 1, 2].map((k) => ({ id: `t${k + 1}`, bufferId: 'buf', name: `V T${k + 1}`, n: k + 1, start: 4, offset: 2 + k * 4, duration: 4 }));
const BUF_LEN = 16;
const len = () => BUF_LEN;

describe('loopPasses', () => {
  it('teilt eine durchgehende Aufnahme in Durchläufe ab dem Loop-Anfang', () => {
    // Vorlauf ab 2 s, drei volle Durchläufe und 0,5 s vom vierten
    const p = loopPasses(2, 2 + 12 + 0.5, loop);
    expect(p).toHaveLength(3);
    expect(p.map((x) => x.offset)).toEqual([2, 6, 10]);
    expect(p.every((x) => x.start === 4 && x.duration === 4 && x.complete)).toBe(true);
  });

  it('behält einen langen letzten Durchlauf als unvollständigen Take', () => {
    const p = loopPasses(2, 2 + 4 + 2.5, loop);
    expect(p).toHaveLength(2);
    expect(p[1]).toMatchObject({ start: 4, offset: 6, complete: false });
    expect(p[1].duration).toBeCloseTo(2.5, 9);
  });

  it('startet die Aufnahme zu spät, beginnt der erste Take entsprechend später', () => {
    const p = loopPasses(4.5, 7.5, loop);
    expect(p[0]).toMatchObject({ start: 4.5, offset: 0, complete: false });
    expect(p[0].duration).toBeCloseTo(3.5, 9);
    expect(p[1]).toMatchObject({ start: 4, offset: 3.5, duration: 4, complete: true });
  });

  it('liefert nichts ohne Aufnahme oder Loop', () => {
    expect(loopPasses(2, 0, loop)).toEqual([]);
    expect(loopPasses(2, 5, { start: 4, end: 4 })).toEqual([]);
    expect(loopPasses(2, 2.5, loop)).toEqual([]);
  });
});

describe('Comping', () => {
  it('legt einen ganzen Take auf eine leere Spur', () => {
    const out = compTake([], takes[2], 4, 8, len);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ bufferId: 'buf', start: 4, offset: 10, duration: 4, name: 'V T3' });
    expect(fromTake(out[0], takes[2])).toBe(true);
    expect(fromTake(out[0], takes[1])).toBe(false);
  });

  it('ersetzt einen Bereich mit kurzen Crossfades an beiden Schnitten', () => {
    const base = compTake([], takes[2], 4, 8, len);
    const out = compTake(base, takes[0], 5, 6, len);
    expect(out).toHaveLength(3);
    const [a, b, c] = out;
    expect(fromTake(a, takes[2]) && fromTake(b, takes[0]) && fromTake(c, takes[2])).toBe(true);
    // Schnitt bei 5 s, Crossfade mittig darüber
    expect(a.start + a.duration).toBeCloseTo(5 + COMP_XFADE / 2, 9);
    expect(b.start).toBeCloseTo(5 - COMP_XFADE / 2, 9);
    expect(a.fadeOut).toBeCloseTo(COMP_XFADE, 9);
    expect(b.fadeIn).toBeCloseTo(COMP_XFADE, 9);
    expect(b.start + b.duration).toBeCloseTo(6 + COMP_XFADE / 2, 9);
    expect(c.start).toBeCloseTo(6 - COMP_XFADE / 2, 9);
    // Lage im Buffer bleibt beim Verlängern in die Handles erhalten
    expect(b.offset - b.start).toBeCloseTo(takes[0].offset - takes[0].start, 9);
    // Eingabe unverändert
    expect(base).toHaveLength(1);
    expect(base[0].duration).toBe(4);
  });

  it('wird beim Zurücktauschen wieder ein einziger Clip', () => {
    let clips = compTake([], takes[2], 4, 8, len);
    clips = compTake(clips, takes[0], 5, 6, len);
    const seg = segmentAt(clips, takes[2], 5.5)!;
    expect(seg.start).toBeCloseTo(5, 9);
    expect(seg.end).toBeCloseTo(6, 9);
    clips = compTake(clips, takes[2], seg.start, seg.end, len);
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ start: 4, duration: 4, offset: 10 });
    expect(clips[0].fadeIn).toBeUndefined();
    expect(clips[0].fadeOut).toBeUndefined();
  });

  it('wandert beim mehrfachen Tauschen nicht weg (Schnitt bleibt in der Crossfade-Mitte)', () => {
    let clips = compTake([], takes[2], 4, 8, len);
    clips = compTake(clips, takes[0], 5, 6, len);
    for (const t of [takes[1], takes[0], takes[1]]) {
      const seg = segmentAt(clips, t, 5.5)!;
      clips = compTake(clips, t, seg.start, seg.end, len);
    }
    const segs = compSegments(clips, takes[1]);
    expect(segs).toHaveLength(1);
    expect(segs[0].start).toBeCloseTo(5 - COMP_XFADE / 2, 6);
    expect(segs[0].end).toBeCloseTo(6 + COMP_XFADE / 2, 6);
    expect(clips).toHaveLength(3);
  });

  it('Antippen in einer Lücke füllt die Lücke aus dem Take', () => {
    const other: Clip = { id: 'x', bufferId: 'other', name: 'x', start: 0, offset: 0, duration: 5 };
    const seg = segmentAt([other], takes[0], 6);
    expect(seg).toEqual({ start: 5, end: 8 });
    expect(segmentAt([other], takes[0], 9)).toBeNull();
  });

  it('begrenzt den Bereich auf den Take und ignoriert Winzigkeiten', () => {
    const out = compTake([], takes[0], 0, 100, len);
    expect(out[0]).toMatchObject({ start: 4, duration: 4 });
    expect(compTake(out, takes[1], 5, 5.001, len)).toEqual(out);
  });

  it('mergeAdjacent verschmilzt nur lückenlos passendes Material', () => {
    const a: Clip = { id: 'a', bufferId: 'b', name: 'a', start: 0, offset: 1, duration: 1, fadeIn: 0.1 };
    const b: Clip = { id: 'b', bufferId: 'b', name: 'b', start: 1, offset: 2, duration: 1, fadeOut: 0.2 };
    const c: Clip = { id: 'c', bufferId: 'b', name: 'c', start: 2, offset: 5, duration: 1 };
    const out = mergeAdjacent([b, c, a]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ id: 'a', start: 0, duration: 2, fadeIn: 0.1, fadeOut: 0.2 });
  });
});

describe('Takes im Modell', () => {
  it('nummeriert fortlaufend', () => {
    expect(nextTakeNumber([])).toBe(1);
    expect(nextTakeNumber(takes)).toBe(4);
  });

  it('neue und alte Spuren haben eine (leere) Take-Liste, Ordner keine', () => {
    expect(createTrack(0).takes).toEqual([]);
    const saved = createProject();
    for (const t of saved.tracks) delete (t as Partial<typeof t>).takes;
    const p = normalizeProject(saved);
    expect(p.tracks.every((t) => Array.isArray(t.takes) && t.takes.length === 0)).toBe(true);
  });

  it('bereinigt gespeicherte Takes', () => {
    const out = normalizeTakes([takes[1], { bufferId: 'x', start: 1, offset: 0, duration: -1 }, null, { ...takes[0], id: 't2' }]);
    expect(out.map((t) => t.n)).toEqual([1, 2]);
    expect(new Set(out.map((t) => t.id)).size).toBe(2);
    expect(normalizeTakes('kaputt')).toEqual([]);
  });

  it('Aufnahmen der Takes bleiben für Undo und Speicher erhalten', () => {
    const p = createProject();
    p.tracks[0].takes = [{ ...takes[0], bufferId: 'nur-im-take' }];
    expect(trackBufferIds(p.tracks[0])).toContain('nur-im-take');
    const h = new History(p);
    expect(h.bufferIds().has('nur-im-take')).toBe(true);
  });
});

describe('mergeAdjacent mit Einschränkung', () => {
  it('verschmilzt nur mit den genannten Clips', () => {
    const a: Clip = { id: 'a', bufferId: 'b', name: 'a', start: 0, offset: 0, duration: 1 };
    const b: Clip = { id: 'b', bufferId: 'b', name: 'b', start: 1, offset: 1, duration: 1 };
    const c: Clip = { id: 'c', bufferId: 'b', name: 'c', start: 2, offset: 2, duration: 1 };
    expect(mergeAdjacent([{ ...a }, { ...b }, { ...c }], new Set(['x']))).toHaveLength(3);
    const out = mergeAdjacent([{ ...a }, { ...b }, { ...c }], new Set(['b']));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'a', duration: 3 });
  });
});
