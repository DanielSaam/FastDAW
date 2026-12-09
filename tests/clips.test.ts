import { describe, expect, it } from 'vitest';
import { clipAt, duplicateClip, duplicateStep, replaceRange, splitClip, trimTake } from '../src/clips';
import type { Clip } from '../src/model';

const clip = (id: string, start: number, duration: number, offset = 0): Clip => ({
  id,
  bufferId: 'b-' + id,
  name: id,
  start,
  offset,
  duration,
});

describe('replaceRange', () => {
  it('lässt Clips außerhalb des Bereichs unverändert', () => {
    const a = clip('a', 0, 2);
    const b = clip('b', 5, 2);
    expect(replaceRange([a, b], 2, 5)).toEqual([a, b]);
  });

  it('entfernt Clips, die komplett im Bereich liegen', () => {
    expect(replaceRange([clip('a', 1, 1)], 0, 3)).toEqual([]);
  });

  it('kürzt einen Clip, der hinten in den Bereich ragt', () => {
    const [c] = replaceRange([clip('a', 0, 4)], 3, 10);
    expect(c).toMatchObject({ id: 'a', start: 0, offset: 0, duration: 3 });
  });

  it('schneidet vorne ab und verschiebt den Offset', () => {
    const [c] = replaceRange([clip('a', 2, 4, 1)], 0, 3);
    expect(c).toMatchObject({ id: 'a', start: 3, offset: 2, duration: 3 });
  });

  it('teilt einen Clip, der den Bereich überspannt, in zwei Teile mit eigenen ids', () => {
    const out = replaceRange([clip('a', 0, 10)], 4, 6);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ id: 'a', start: 0, offset: 0, duration: 4 });
    expect(out[1]).toMatchObject({ start: 6, offset: 6, duration: 4, bufferId: 'b-a' });
    expect(out[1].id).not.toBe('a');
  });

  it('ignoriert den Clip mit der except-id', () => {
    const moved = clip('m', 2, 2);
    const other = clip('o', 0, 10);
    const out = replaceRange([moved, other], 2, 4, 'm');
    expect(out).toContain(moved);
    expect(out.filter((c) => c.bufferId === 'b-o').map((c) => [c.start, c.duration])).toEqual([
      [0, 2],
      [4, 6],
    ]);
  });

  it('verändert das Eingabe-Array nicht', () => {
    const input = [clip('a', 0, 10)];
    const copy = structuredClone(input);
    replaceRange(input, 2, 3);
    expect(input).toEqual(copy);
  });
});

describe('splitClip / clipAt', () => {
  it('trennt an der richtigen Stelle und hält das Audio lückenlos', () => {
    const c = clip('a', 2, 6, 1);
    const [l, r] = splitClip(c, 5);
    expect(l).toMatchObject({ id: 'a', start: 2, offset: 1, duration: 3 });
    expect(r).toMatchObject({ start: 5, offset: 4, duration: 3 });
    expect(l.offset + l.duration).toBeCloseTo(r.offset);
  });

  it('findet keinen Clip direkt am Rand', () => {
    const c = clip('a', 2, 6);
    expect(clipAt([c], 2)).toBeUndefined();
    expect(clipAt([c], 8)).toBeUndefined();
    expect(clipAt([c], 4)).toBe(c);
  });
});

describe('duplicateStep', () => {
  it('legt die Kopie im Slip-Modus direkt hinter den Clip', () => {
    expect(duplicateStep(0.37, null)).toBeCloseTo(0.37);
  });
  it('rundet im Grid-Modus auf volle Rasterschritte auf', () => {
    expect(duplicateStep(0.1, 0.125)).toBeCloseTo(0.125);
    expect(duplicateStep(1.9, 0.125)).toBeCloseTo(2);
    expect(duplicateStep(0.25, 0.125)).toBeCloseTo(0.25);
  });
});

describe('duplicateClip', () => {
  it('setzt eine Kopie mit neuer id direkt dahinter und übernimmt Fades und Gain', () => {
    const a = { ...clip('a', 1, 0.5, 2), fadeIn: 0.01, gainDb: -3 };
    const { clips, copies } = duplicateClip([a], a, 1, 0.5);
    expect(clips).toHaveLength(2);
    expect(copies[0]).toMatchObject({ start: 1.5, offset: 2, duration: 0.5, fadeIn: 0.01, gainDb: -3, bufferId: 'b-a' });
    expect(copies[0].id).not.toBe('a');
  });
  it('wiederholt n-mal hintereinander', () => {
    const a = clip('a', 0, 0.1);
    const { copies } = duplicateClip([a], a, 4, 0.125);
    expect(copies.map((c) => c.start)).toEqual([0.125, 0.25, 0.375, 0.5].map((x) => expect.closeTo(x, 9)));
  });
  it('überschreibt, was an der Zielstelle liegt', () => {
    const a = clip('a', 0, 1);
    const b = clip('b', 1.5, 2);
    const { clips } = duplicateClip([a, b], a, 1, 1);
    const rest = clips.find((c) => c.bufferId === 'b-b')!;
    expect(rest).toMatchObject({ start: 2, offset: 0.5, duration: 1.5 });
    expect(clips).toHaveLength(3);
  });
});

describe('trimTake', () => {
  it('schneidet Vorzähler/Latenz-Überhang vor dem Startpunkt ab', () => {
    expect(trimTake(-0.25, 5, 0)).toEqual({ start: 0, offset: 0.25, duration: 4.75 });
  });
  it('lässt einen Take ab dem Startpunkt unverändert', () => {
    expect(trimTake(3, 5, 2)).toEqual({ start: 3, offset: 0, duration: 5 });
  });
  it('Punch-In: schneidet Vorlauf und alles nach dem Punch-Out ab', () => {
    // Take beginnt einen Takt (2 s) vor dem Punch-In bei 4 s und läuft bis 9 s, Punch-Out bei 6 s
    expect(trimTake(2, 7, 4, 6)).toEqual({ start: 4, offset: 2, duration: 2 });
  });
  it('Punch-In: zu früh gestoppt bleibt der Take kürzer', () => {
    expect(trimTake(2, 3, 4, 6)).toEqual({ start: 4, offset: 2, duration: 1 });
  });
});
