import { describe, expect, it, vi } from 'vitest';
import { mixTail } from '../src/auxsend';
import { createUnit } from '../src/fx/registry';
import { edgePartner } from '../src/groups';
import { canDrop, dropAt, dropProblem, moveTrack, stepDrop } from '../src/order';
import {
  type Clip,
  type Project,
  type Track,
  MAX_NEST,
  TRACK_PALETTE,
  busChain,
  canNest,
  createFolder,
  createProject,
  isAudible,
  nestDepth,
  normalizeProject,
  orderFolders,
  outputOf,
  shownTracks,
  soloed,
} from '../src/model';

vi.mock('../src/audio/engine', () => ({
  AudioEngine: class {
    buffers = new Map();
    playing = false;
    recording = false;
    sync() {}
    position() {
      return 0;
    }
    holdAuto() {}
    releaseAuto() {}
  },
}));
vi.mock('../src/storage/db', () => ({ saveProject: async () => {}, pruneAudio: async () => {} }));
(globalThis as unknown as { window: unknown }).window = globalThis;
const { App } = await import('../src/app');

const names = (ts: readonly Track[]) => ts.map((t) => t.name);

/** A B C D (Spuren), dazu Ordner DRUMS mit A, B und Ordner BAND (leer) */
function setup(): { p: Project; a: Track; b: Track; c: Track; d: Track; drums: Track; band: Track } {
  const p = createProject();
  const [a, b, c, d] = p.tracks;
  a.name = 'A';
  b.name = 'B';
  c.name = 'C';
  d.name = 'D';
  const drums = createFolder('DRUMS', false);
  const band = createFolder('BAND', false);
  p.tracks = [drums, a, b, c, d, band];
  a.folderId = drums.id;
  b.folderId = drums.id;
  return { p, a, b, c, d, drums, band };
}

describe('Ordner in Ordnern', () => {
  it('orderFolders stellt verschachtelte Inhalte direkt unter ihren Ordner', () => {
    const { p, a, drums, band } = setup();
    drums.folderId = band.id;
    a.folderId = drums.id;
    expect(names(orderFolders(p.tracks))).toEqual(['C', 'D', 'BAND', 'DRUMS', 'A', 'B']);
  });

  it('Mute und Solo wirken über alle Ebenen', () => {
    const { p, a, c, drums, band } = setup();
    drums.folderId = band.id;
    p.tracks = orderFolders(p.tracks);
    band.mute = true;
    expect(isAudible(p, a)).toBe(false);
    expect(isAudible(p, c)).toBe(true);
    band.mute = false;
    band.solo = true;
    expect(soloed(p.tracks, a)).toBe(true);
    expect(isAudible(p, c)).toBe(false);
    band.solo = false;
    a.solo = true;
    // Ein äußerer Ordner ist hörbar, sobald etwas in ihm Solo hat
    expect(soloed(p.tracks, band)).toBe(true);
  });

  it('Zugeklappter äußerer Ordner verbirgt auch den Inhalt der Unterordner', () => {
    const { p, drums, band } = setup();
    drums.folderId = band.id;
    p.tracks = orderFolders(p.tracks);
    band.collapsed = true;
    expect(names(shownTracks(p))).toEqual(['C', 'D', 'BAND']);
  });

  it('Routing: Spur läuft in den nächsten Routing-Ordner, ein Bus im Bus in den äußeren', () => {
    const { p, a, drums, band } = setup();
    drums.folderId = band.id;
    band.bus = true;
    p.tracks = orderFolders(p.tracks);
    // DRUMS ist nur ein Ordner: A läuft über ihn hinweg in BAND
    expect(outputOf(p, a)).toBe(band.id);
    drums.bus = true;
    expect(outputOf(p, a)).toBe(drums.id);
    expect(outputOf(p, drums)).toBe(band.id);
    expect(busChain(p, a).map((t) => t.name)).toEqual(['DRUMS', 'BAND']);
  });

  it('Ausklang zählt die Racks aller Routing-Ordner auf dem Weg', () => {
    const { p, a, drums, band } = setup();
    drums.folderId = band.id;
    drums.bus = band.bus = true;
    p.tracks = orderFolders(p.tracks);
    p.tracks.forEach((t) => (t.mute = t !== a && t !== drums && t !== band));
    const base = mixTail(p);
    band.fx = [createUnit('echo')];
    const one = mixTail(p);
    drums.fx = [createUnit('echo')];
    expect(one).toBeGreaterThan(base);
    expect(mixTail(p)).toBeGreaterThan(one);
  });

  it('höchstens MAX_NEST Ebenen, kein Ordner in sich selbst', () => {
    const { p, drums, band } = setup();
    const third = createFolder('X', false);
    const fourth = createFolder('Y', false);
    p.tracks.push(third, fourth);
    expect(canNest(p.tracks, drums, drums.id)).toBe(false);
    drums.folderId = band.id;
    expect(canNest(p.tracks, band, drums.id)).toBe(false);
    third.folderId = drums.id;
    expect(nestDepth(p.tracks, third)).toBe(2);
    expect(MAX_NEST).toBe(3);
    expect(canNest(p.tracks, fourth, third.id)).toBe(false);
    // Eine Spur darf in den innersten Ordner
    expect(canNest(p.tracks, p.tracks[1], third.id)).toBe(true);
  });

  it('normalizeProject löst Kreise und zu tiefe Verschachtelung auf', () => {
    const { p, drums, band } = setup();
    drums.folderId = band.id;
    band.folderId = drums.id;
    const n = normalizeProject(JSON.parse(JSON.stringify(p)));
    const nd = n.tracks.find((t) => t.id === drums.id)!;
    const nb = n.tracks.find((t) => t.id === band.id)!;
    expect(!nd.folderId || !nb.folderId).toBe(true);
    expect(n.tracks).toHaveLength(p.tracks.length);
  });
});

describe('Spuren umsortieren', () => {
  it('vor eine Spur: übernimmt deren Ordner', () => {
    const { p, a, c, d, drums } = setup();
    const next = moveTrack(p.tracks, d.id, { kind: 'before', id: a.id })!;
    expect(names(next)).toEqual(['DRUMS', 'D', 'A', 'B', 'C', 'BAND']);
    expect(d.folderId).toBe(drums.id);
    // und wieder heraus: vor C, das in keinem Ordner liegt
    const back = moveTrack(next, d.id, { kind: 'before', id: c.id })!;
    expect(names(back)).toEqual(['DRUMS', 'A', 'B', 'D', 'C', 'BAND']);
    expect(d.folderId).toBeNull();
  });

  it('in einen Ordner: ans Ende seines Inhalts', () => {
    const { p, c, drums } = setup();
    const next = moveTrack(p.tracks, c.id, { kind: 'inside', id: drums.id })!;
    expect(names(next)).toEqual(['DRUMS', 'A', 'B', 'C', 'D', 'BAND']);
    expect(c.folderId).toBe(drums.id);
  });

  it('ein Ordner nimmt seinen Inhalt mit, auch in einen anderen Ordner', () => {
    const { p, a, drums, band } = setup();
    const next = moveTrack(p.tracks, drums.id, { kind: 'inside', id: band.id })!;
    expect(names(next)).toEqual(['C', 'D', 'BAND', 'DRUMS', 'A', 'B']);
    expect(drums.folderId).toBe(band.id);
    expect(a.folderId).toBe(drums.id);
    const end = moveTrack(next, drums.id, { kind: 'end' })!;
    expect(names(end)).toEqual(['C', 'D', 'BAND', 'DRUMS', 'A', 'B']);
    expect(drums.folderId).toBeNull();
  });

  it('nicht in sich selbst; an der eigenen Stelle ändert sich nichts', () => {
    const { p, a, b, drums } = setup();
    expect(moveTrack(p.tracks, drums.id, { kind: 'before', id: b.id })).toBeNull();
    expect(dropProblem(p.tracks, drums.id, { kind: 'before', id: b.id })).toBe('self');
    expect(moveTrack(p.tracks, a.id, { kind: 'before', id: b.id })).toBeNull();
    expect(dropProblem(p.tracks, a.id, { kind: 'before', id: b.id })).toBeNull();
    expect(canDrop(p.tracks, a.id, { kind: 'end' })).toBe(true);
    // canDrop ändert nichts
    expect(a.folderId).toBe(drums.id);
  });

  it('dropAt: Mitte eines Ordners = hinein, sonst die Lücke davor bzw. dahinter', () => {
    const { p, a, b, drums } = setup();
    const shown = shownTracks(p);
    expect(dropAt(shown, 0.5)).toEqual({ kind: 'inside', id: drums.id });
    expect(dropAt(shown, 0.1)).toEqual({ kind: 'before', id: drums.id });
    expect(dropAt(shown, 0.9)).toEqual({ kind: 'before', id: a.id });
    expect(dropAt(shown, 1.6)).toEqual({ kind: 'before', id: b.id });
    expect(dropAt(shown, 5.9)).toEqual({ kind: 'end' });
    expect(dropAt(shown, 99)).toEqual({ kind: 'end' });
  });
});

describe('App: umsortieren, Farben, Ordner löschen', () => {
  function app() {
    const a = new App();
    const s = setup();
    a.project = s.p;
    return { app: a, ...s };
  }

  it('moveTrack ist ein Undo-Schritt', () => {
    const { app: a, d, drums } = app();
    a.changed(true);
    expect(a.moveTrack(d.id, { kind: 'inside', id: drums.id })).toBe(true);
    expect(names(a.project.tracks)).toEqual(['DRUMS', 'A', 'B', 'D', 'C', 'BAND']);
    a.undo();
    expect(names(a.project.tracks)).toEqual(['DRUMS', 'A', 'B', 'C', 'D', 'BAND']);
    expect(a.project.tracks.find((t) => t.name === 'D')!.folderId).toBeNull();
  });

  it('Farbe setzen, bei Ordnern auf Wunsch samt Inhalt; bleibt beim Speichern erhalten', () => {
    const { app: a, a: ta, c, drums } = app();
    a.setTrackColor(c.id, TRACK_PALETTE[12]);
    expect(c.color).toBe(TRACK_PALETTE[12]);
    a.setTrackColor(drums.id, TRACK_PALETTE[20], true);
    expect(ta.color).toBe(TRACK_PALETTE[20]);
    const n = normalizeProject(JSON.parse(JSON.stringify(a.project)));
    expect(n.tracks.find((t) => t.id === c.id)!.color).toBe(TRACK_PALETTE[12]);
    // Kaputte Farbe aus alter Session: Standardfarbe
    const raw = JSON.parse(JSON.stringify(a.project));
    raw.tracks[0].color = 'rot';
    expect(normalizeProject(raw).tracks[0].color).toMatch(/^#/);
  });

  it('Ordner im Ordner löschen: Inhalt rückt in den äußeren Ordner', () => {
    const { app: a, a: ta, drums, band } = app();
    a.moveTrack(drums.id, { kind: 'inside', id: band.id });
    a.removeTrack(drums.id);
    expect(ta.folderId).toBe(band.id);
  });

  it('In Ordner…: Ordner lassen sich in Ordner legen, aber nicht zu tief', () => {
    const { app: a, drums, band } = app();
    a.moveToFolder(drums.id, band.id);
    expect(drums.folderId).toBe(band.id);
    a.moveToFolder(band.id, drums.id);
    expect(band.folderId).toBeNull();
  });
});

describe('Edit-Gruppe: Partner für Fades', () => {
  const clip = (id: string, start: number, duration: number): Clip => ({ id, bufferId: id, name: id, start, offset: 0, duration });
  it('findet den Clip mit derselben Kante, nicht zu weit weg', () => {
    const clips = [clip('a', 0, 4), clip('b', 4.02, 3), clip('c', 10, 2)];
    expect(edgePartner(clips, 4, 'in')?.id).toBe('b');
    expect(edgePartner(clips, 4, 'out')?.id).toBe('a');
    expect(edgePartner(clips, 8.5, 'in')).toBeUndefined();
    expect(edgePartner(clips, 12.3, 'out')?.id).toBe('c');
  });
});

describe('Spurmenü: Nach oben / Nach unten', () => {
  type T = { id: string; kind: 'audio' | 'folder'; folderId: string | null; hidden?: boolean };
  const order = (ts: T[]) => ts.map((x) => x.id).join(' ');
  const step = (ts: T[], id: string, dir: -1 | 1) => {
    const d = stepDrop(ts, id, dir);
    return d ? moveTrack(ts, id, d) : null;
  };

  it('tauscht mit dem Nachbarn auf derselben Ebene, Ordner samt Inhalt', () => {
    const ts: T[] = [
      { id: 'a', kind: 'audio', folderId: null },
      { id: 'F', kind: 'folder', folderId: null },
      { id: 'f1', kind: 'audio', folderId: 'F' },
      { id: 'f2', kind: 'audio', folderId: 'F' },
      { id: 'b', kind: 'audio', folderId: null },
    ];
    expect(order(step(ts, 'b', -1)!)).toBe('a b F f1 f2');
    expect(order(step(ts, 'a', 1)!)).toBe('F f1 f2 a b');
    expect(order(step(ts, 'F', 1)!)).toBe('a b F f1 f2');
    // Im Ordner bleibt die Spur drin
    const down = step(ts, 'f1', 1)!;
    expect(order(down)).toBe('a F f2 f1 b');
    expect(down.find((x) => x.id === 'f1')!.folderId).toBe('F');
    expect(order(step(ts, 'f2', -1)!)).toBe('a F f2 f1 b');
  });

  it('am Rand der Ebene geht es nicht weiter, ausgeblendete Spuren zählen nicht', () => {
    const ts: T[] = [
      { id: 'a', kind: 'audio', folderId: null },
      { id: 'F', kind: 'folder', folderId: null },
      { id: 'f1', kind: 'audio', folderId: 'F' },
      { id: 'h', kind: 'audio', folderId: null, hidden: true },
    ];
    expect(stepDrop(ts, 'a', -1)).toBeNull();
    expect(stepDrop(ts, 'f1', -1)).toBeNull();
    expect(stepDrop(ts, 'f1', 1)).toBeNull();
    expect(stepDrop(ts, 'F', 1)).toBeNull();
    expect(order(step(ts, 'F', -1)!)).toBe('F f1 a h');
  });
});
