import { describe, expect, it } from 'vitest';
import { History } from '../src/history';
import { type Clip, createProject, createTrack } from '../src/model';
import { createUnit } from '../src/fx/registry';

const clip = (id: string, bufferId: string, start = 0): Clip => ({ id, bufferId, name: id, start, offset: 0, duration: 2 });

describe('Undo/Redo', () => {
  it('ohne Änderung entsteht kein Schritt', () => {
    const p = createProject();
    const h = new History(p);
    expect(h.commit(p)).toBe(false);
    expect(h.canUndo).toBe(false);
    expect(h.undo(p)).toBeNull();
  });

  it('nimmt Schritte in umgekehrter Reihenfolge zurück und wiederholt sie', () => {
    let p = createProject();
    const h = new History(p);
    p.tracks[0].volumeDb = -6;
    expect(h.commit(p)).toBe(true);
    p.tracks[0].name = 'Kick';
    h.commit(p);
    p = h.undo(p)!;
    expect(p.tracks[0].name).toBe('Audio 1');
    expect(p.tracks[0].volumeDb).toBe(-6);
    p = h.undo(p)!;
    expect(p.tracks[0].volumeDb).toBe(0);
    expect(h.canUndo).toBe(false);
    p = h.redo(p)!;
    p = h.redo(p)!;
    expect(p.tracks[0].name).toBe('Kick');
    expect(h.canRedo).toBe(false);
  });

  it('viele Zwischenwerte einer Fader-Fahrt sind ein Schritt, wenn nur am Ende festgehalten wird', () => {
    let p = createProject();
    const h = new History(p);
    for (let db = 0; db >= -20; db--) p.tracks[1].volumeDb = db;
    h.commit(p);
    p = h.undo(p)!;
    expect(p.tracks[1].volumeDb).toBe(0);
    expect(h.canUndo).toBe(false);
  });

  it('eine neue Änderung nach Undo verwirft die Redo-Liste', () => {
    let p = createProject();
    const h = new History(p);
    p.bpm = 90;
    h.commit(p);
    p = h.undo(p)!;
    p.bpm = 140;
    h.commit(p);
    expect(h.canRedo).toBe(false);
    expect(h.undo(p)!.bpm).toBe(120);
  });

  it('deckt Spuren, Clips, Marker, Loop, EQ, Kompressor, FX und Master ab', () => {
    let p = createProject();
    const before = structuredClone(p);
    const h = new History(p);
    p.tracks.push(createTrack(4));
    p.tracks[0].clips.push(clip('c1', 'buf1'));
    p.markers.push({ id: 'm1', name: 'Marker 1', time: 4 });
    p.sections.push({ id: 's1', name: 'Refrain', color: '#5b7fb8', start: 0, end: 8 });
    p.loop = { start: 2, end: 6 };
    p.tracks[0].eq.on = !p.tracks[0].eq.on;
    p.tracks[0].comp.on = !p.tracks[0].comp.on;
    p.tracks[0].fx.push(createUnit('tape')!);
    p.master.width.amount = 150;
    p.masterDb = -3;
    const edited = structuredClone(p);
    h.commit(p);
    p = h.undo(p)!;
    expect(p).toEqual(before);
    expect(p.tracks).toHaveLength(4);
    expect(p.tracks[0].clips).toHaveLength(0);
    expect(p.tracks[0].fx).toHaveLength(0);
    expect(p.markers).toHaveLength(0);
    expect(p.loop).toBeNull();
    expect(p.masterDb).toBe(0);
    p = h.redo(p)!;
    expect(p).toEqual(edited);
  });

  it('Fader ganz unten (-Infinity) übersteht Undo', () => {
    let p = createProject();
    const h = new History(p);
    p.tracks[0].volumeDb = -Infinity;
    h.commit(p);
    p.tracks[0].volumeDb = 0;
    h.commit(p);
    p = h.undo(p)!;
    expect(p.tracks[0].volumeDb).toBe(-Infinity);
  });

  it('Solo, Record Enable und Transportschalter sind keine Undo-Schritte und bleiben bei Undo stehen', () => {
    let p = createProject();
    const h = new History(p);
    p.tracks[0].solo = true;
    p.tracks[1].armed = true;
    p.metronome = true;
    p.countIn = true;
    expect(h.commit(p)).toBe(false);
    p.tracks[0].pan = 0.5;
    h.commit(p);
    p = h.undo(p)!;
    expect(p.tracks[0].pan).toBe(0);
    expect(p.tracks[0].solo).toBe(true);
    expect(p.tracks[1].armed).toBe(true);
    expect(p.metronome).toBe(true);
    expect(p.countIn).toBe(true);
  });

  it('Der Rasterwert ist kein Undo-Schritt und bleibt bei Undo stehen', () => {
    let p = createProject();
    const h = new History(p);
    p.gridValue = '1/8T';
    expect(h.commit(p)).toBe(false);
    p.tracks[0].pan = 0.5;
    h.commit(p);
    p = h.undo(p)!;
    expect(p.gridValue).toBe('1/8T');
  });

  it('Loop Playback geht aus, wenn Undo den Loop-Bereich entfernt', () => {
    let p = createProject();
    const h = new History(p);
    p.loop = { start: 0, end: 4 };
    p.loopOn = true;
    h.commit(p);
    p = h.undo(p)!;
    expect(p.loop).toBeNull();
    expect(p.loopOn).toBe(false);
  });

  it('gelöschte Clips halten ihre Aufnahme fest, bis kein Stand sie mehr braucht', () => {
    let p = createProject();
    p.tracks[0].clips.push(clip('c1', 'buf1'));
    const h = new History(p, 2);
    p.tracks[0].clips = [];
    h.commit(p);
    expect(h.bufferIds().has('buf1')).toBe(true);
    // Undo und Redo: die Aufnahme bleibt erreichbar
    p = h.undo(p)!;
    expect(p.tracks[0].clips[0].bufferId).toBe('buf1');
    p = h.redo(p)!;
    expect(h.bufferIds().has('buf1')).toBe(true);
    // Limit 2: nach zwei weiteren Schritten fällt der Stand mit dem Clip heraus
    p.bpm = 100;
    h.commit(p);
    expect(h.bufferIds().has('buf1')).toBe(true);
    p.bpm = 110;
    h.commit(p);
    expect(h.bufferIds().has('buf1')).toBe(false);
  });

  it('ein verworfener Redo-Stand gibt seine Aufnahme frei', () => {
    let p = createProject();
    const h = new History(p);
    p.tracks[0].clips.push(clip('take', 'bufTake'));
    h.commit(p);
    p = h.undo(p)!;
    expect(h.bufferIds().has('bufTake')).toBe(true);
    p.bpm = 99;
    h.commit(p);
    expect(h.bufferIds().has('bufTake')).toBe(false);
  });

  it('Schnappschüsse enthalten keine Audiodaten und bleiben klein', () => {
    const p = createProject();
    p.tracks = Array.from({ length: 32 }, (_, i) => createTrack(i));
    for (const t of p.tracks) for (let i = 0; i < 20; i++) t.clips.push(clip(`${t.id}-${i}`, `b${i}`, i * 2));
    const h = new History(p);
    for (let i = 0; i < 200; i++) {
      p.tracks[0].volumeDb = -i / 10;
      h.commit(p);
    }
    // Limit greift: nicht mehr als 64 Schritte zurück
    let n = 0;
    let cur = p;
    for (let r = h.undo(cur); r; r = h.undo(cur)) {
      cur = r;
      n++;
    }
    expect(n).toBe(64);
  });
});
