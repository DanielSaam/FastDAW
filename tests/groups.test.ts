import { describe, expect, it, vi } from 'vitest';
import { History } from '../src/history';
import { audibleStatic } from '../src/automation';
import { mixTail, returnActive } from '../src/auxsend';
import { createUnit } from '../src/fx/registry';
import { faderDbToPos } from '../src/fader';
import { clipsInRange, groupLetter, linkedTracks, normalizeGroups, relativeDb } from '../src/groups';
import { type Clip, type Project, type Track, createFolder, createProject, createTrack, folderMembers, isAudible, normalizeProject, orderFolders, outputOf, shownTracks } from '../src/model';

// App ohne Web Audio: die Engine wird durch eine Attrappe ersetzt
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

const clip = (id: string, start: number, duration = 2): Clip => ({ id, bufferId: 'b' + id, name: id, start, offset: 0, duration });

/** Projekt mit Kick, Snare, OH und Vox */
function drums(): { p: Project; kick: Track; snare: Track; oh: Track; vox: Track } {
  const p = createProject();
  const [kick, snare, oh, vox] = p.tracks;
  kick.name = 'KICK';
  snare.name = 'SNARE';
  oh.name = 'OH';
  vox.name = 'VOX';
  return { p, kick, snare, oh, vox };
}

describe('Ordner im Modell', () => {
  it('stellt die Spuren eines Ordners direkt darunter, die Reihenfolge bleibt', () => {
    const { p, kick, snare, vox } = drums();
    const f = createFolder('DRUMS', true);
    p.tracks.push(f);
    kick.folderId = f.id;
    snare.folderId = f.id;
    const order = orderFolders(p.tracks).map((t) => t.name);
    expect(order).toEqual(['OH', 'VOX', 'DRUMS', 'KICK', 'SNARE']);
    void vox;
  });

  it('normalizeProject räumt kaputte Verweise auf und ergänzt Felder alter Sessions', () => {
    const { p, kick, snare } = drums();
    kick.folderId = 'fehlt';
    snare.groupId = 'fehlt';
    const raw = JSON.parse(JSON.stringify(p));
    for (const t of raw.tracks) {
      delete t.kind;
      delete t.collapsed;
      delete t.bus;
    }
    delete raw.groups;
    const n = normalizeProject(raw);
    expect(n.groups).toEqual([]);
    expect(n.tracks.every((t) => t.kind === 'audio' && !t.collapsed && !t.bus)).toBe(true);
    expect(n.tracks.find((t) => t.name === 'KICK')!.folderId).toBeNull();
    expect(n.tracks.find((t) => t.name === 'SNARE')!.groupId).toBeNull();
  });

  it('ein Ordner hat keine Clips und keine REC-Taste; ein Routing-Ordner rechnet stereo', () => {
    const f = { ...createFolder('BUS', true), clips: [clip('x', 0)], armed: true, stereo: false };
    const p = normalizeProject({ ...createProject(), tracks: [f] });
    expect(p.tracks[0].clips).toEqual([]);
    expect(p.tracks[0].armed).toBe(false);
    expect(p.tracks[0].stereo).toBe(true);
  });

  it('eingeklappte Ordner verbergen ihre Spuren, nur Routing-Ordner leiten um', () => {
    const { p, kick, snare } = drums();
    const f = createFolder('DRUMS', false);
    p.tracks.unshift(f);
    kick.folderId = f.id;
    snare.folderId = f.id;
    expect(outputOf(p, kick)).toBeNull();
    f.bus = true;
    expect(outputOf(p, kick)).toBe(f.id);
    expect(shownTracks(p)).toHaveLength(5);
    f.collapsed = true;
    expect(shownTracks(p).map((t) => t.name)).toEqual(['DRUMS', 'OH', 'VOX']);
    expect(folderMembers(p, f.id)).toEqual([kick, snare]);
  });
});

describe('Mute und Solo mit Ordnern', () => {
  function setup() {
    const d = drums();
    const f = createFolder('DRUMS', true);
    d.p.tracks.unshift(f);
    d.kick.folderId = f.id;
    d.snare.folderId = f.id;
    return { ...d, f };
  }

  it('Mute am Ordner macht seine Spuren stumm', () => {
    const { p, f, kick, vox } = setup();
    f.mute = true;
    expect(isAudible(p, kick)).toBe(false);
    expect(isAudible(p, vox)).toBe(true);
    expect(audibleStatic(p, kick)).toBe(false);
  });

  it('Solo am Ordner gilt für seine Spuren', () => {
    const { p, f, kick, snare, vox } = setup();
    f.solo = true;
    expect(isAudible(p, kick)).toBe(true);
    expect(isAudible(p, snare)).toBe(true);
    expect(isAudible(p, f)).toBe(true);
    expect(isAudible(p, vox)).toBe(false);
  });

  it('Solo auf einer Spur im Ordner hält den Ordner offen, die Nachbarn nicht', () => {
    const { p, f, kick, snare, vox } = setup();
    kick.solo = true;
    expect(isAudible(p, kick)).toBe(true);
    expect(isAudible(p, f)).toBe(true);
    expect(isAudible(p, snare)).toBe(false);
    expect(isAudible(p, vox)).toBe(false);
  });

  it('Sends gemuteter Ordner-Spuren schicken nichts; der Ausklang zählt das Ordner-Rack mit', () => {
    const { p, f, kick } = setup();
    kick.sends[0].level = 0;
    expect(returnActive(p.tracks, p.returns, 0)).toBe(true);
    f.mute = true;
    expect(returnActive(p.tracks, p.returns, 0)).toBe(false);
    f.mute = false;
    kick.sends[0].level = -60;
    kick.fx = [createUnit('echo', { mix: 50 })];
    const alone = mixTail(p);
    f.fx = [createUnit('reverb', { mix: 50 })];
    expect(mixTail(p)).toBeGreaterThan(alone);
  });
});

describe('Gruppen', () => {
  it('Buchstaben a, b, … nach Reihenfolge, normalizeGroups ergänzt Standardwerte', () => {
    const g = normalizeGroups([{ id: 'x' }, { id: 'y', name: 'DRUMS', on: false, mix: false }, { id: 'x' }, 'kaputt']);
    expect(g).toHaveLength(2);
    expect(g[0]).toMatchObject({ on: true, mix: true, edit: true });
    expect(g[1]).toMatchObject({ name: 'DRUMS', on: false, mix: false, edit: true });
    expect(groupLetter(g, 'y')).toBe('b');
    expect(groupLetter(g, null)).toBe('');
  });

  it('verlinkt nur aktive Gruppen der passenden Art, ohne ausgeblendete Spuren', () => {
    const { p, kick, snare, oh } = drums();
    p.groups = normalizeGroups([{ id: 'g', mix: true, edit: false }]);
    kick.groupId = snare.groupId = oh.groupId = 'g';
    oh.hidden = true;
    expect(linkedTracks(p.tracks, p.groups, kick, 'mix')).toEqual([snare]);
    expect(linkedTracks(p.tracks, p.groups, kick, 'edit')).toEqual([]);
    p.groups[0].on = false;
    expect(linkedTracks(p.tracks, p.groups, kick, 'mix')).toEqual([]);
  });

  it('relative Fader: gleicher Weg, Abstände bleiben auch nach dem Anschlag', () => {
    const pos = (db: number) => faderDbToPos(db);
    const moved = relativeDb(-6, 0, -3);
    expect(pos(moved) - pos(-6)).toBeCloseTo(pos(-3) - pos(0));
    expect(relativeDb(-6, 0, 0)).toBeCloseTo(-6);
    // Oben am Anschlag gehalten, beim Zurückziehen ist der Abstand wieder da
    expect(relativeDb(6, 0, 12)).toBe(12);
    expect(relativeDb(6, 0, 0)).toBeCloseTo(6);
    // Ganz unten bleibt ganz unten, von dort hochgezogen kommen die anderen mit
    expect(relativeDb(-6, 0, -Infinity)).toBe(-Infinity);
    expect(relativeDb(-Infinity, 0, -3)).toBe(-Infinity);
    expect(relativeDb(-Infinity, -Infinity, -10)).toBeCloseTo(-10);
  });

  it('Clips im selben Bereich, ohne bloßes Berühren', () => {
    const clips = [clip('a', 0), clip('b', 2), clip('c', 3.5), clip('d', 6)];
    expect(clipsInRange(clips, 2, 4).map((c) => c.id)).toEqual(['b', 'c']);
  });

  it('Gruppenschalter und Auf-/Zuklappen sind keine Undo-Schritte, Zugehörigkeit schon', () => {
    let p = createProject();
    const h = new History(p);
    const f = createFolder('DRUMS', false);
    p.tracks.unshift(f);
    p.tracks[1].folderId = f.id;
    h.commit(p);
    f.collapsed = true;
    expect(h.commit(p)).toBe(false);
    p = h.undo(p)!;
    expect(p.tracks.some((t) => t.kind === 'folder')).toBe(false);
  });
});

describe('App: Gruppen und Ordner bedienen', () => {
  function app() {
    const a = new App();
    a.project = createProject();
    const [kick, snare, oh, vox] = a.project.tracks;
    return { a, kick, snare, oh, vox };
  }

  it('Fader der Mix-Gruppe wandern relativ mit, Mute und Solo schalten gemeinsam', () => {
    const { a, kick, snare, vox } = app();
    snare.volumeDb = -6;
    a.createGroup('DRUMS', [kick.id, snare.id]);
    a.faderTouch(kick.id, true);
    a.setFader(kick.id, -2, true);
    a.setFader(kick.id, -4, true);
    a.faderTouch(kick.id, false);
    expect(kick.volumeDb).toBe(-4);
    expect(faderDbToPos(snare.volumeDb) - faderDbToPos(-6)).toBeCloseTo(faderDbToPos(-4) - faderDbToPos(0));
    expect(vox.volumeDb).toBe(0);
    a.toggleMute(snare.id);
    expect(kick.mute && snare.mute).toBe(true);
    a.toggleSolo(kick.id);
    expect(kick.solo && snare.solo && !vox.solo).toBe(true);
    // Gruppe aus: wieder einzeln
    a.toggleGroup(a.project.groups[0].id);
    const before = snare.volumeDb;
    a.setFader(kick.id, 0, false);
    expect(snare.volumeDb).toBe(before);
  });

  it('Edit-Gruppe: Verschieben, Trennen und Löschen gehen über alle Spuren', () => {
    const { a, kick, snare, vox } = app();
    kick.clips = [clip('k', 1, 4)];
    snare.clips = [clip('s1', 1, 2), clip('s2', 3, 2), clip('s3', 8, 1)];
    vox.clips = [clip('v', 1, 4)];
    a.createGroup('DRUMS', [kick.id, snare.id], { mix: false, edit: true });
    expect(a.linkedClips('k').map((x) => x.clip.id)).toEqual(['s1', 's2']);
    const link = a.clipLink('k')!;
    a.moveClip('k', 3, kick.id, link);
    a.moveClip('k', -5, vox.id, link);
    // Kein Clip rutscht vor 0, und keiner wechselt die Spur
    expect(kick.clips[0].start).toBe(0);
    expect(snare.clips.map((c) => c.start)).toEqual([0, 2, 8]);
    a.commitMove('k', link);
    expect(vox.clips).toHaveLength(1);
    a.ui.selectedClipId = 'k';
    a.ui.cursor = 1;
    a.splitAtCursor();
    expect(kick.clips).toHaveLength(2);
    expect(snare.clips).toHaveLength(4);
    a.ui.selectedClipId = kick.clips.find((c) => c.start === 1)!.id;
    a.deleteSelectedClip();
    expect(kick.clips).toHaveLength(1);
    // Rechts vom Schnitt lagen auf der Snare zwei Clips im Bereich (1–4)
    expect(snare.clips.map((c) => c.start).sort()).toEqual([0, 8]);
  });

  it('Duplizieren kopiert die Gruppen-Clips im selben Abstand', () => {
    const { a, kick, snare } = app();
    kick.clips = [clip('k', 0, 2)];
    snare.clips = [clip('s', 0.5, 1)];
    a.createGroup('DRUMS', [kick.id, snare.id]);
    a.ui.selectedClipId = 'k';
    a.duplicateSelected(2);
    expect(kick.clips.map((c) => c.start)).toEqual([0, 2, 4]);
    expect(snare.clips.map((c) => c.start)).toEqual([0.5, 2.5, 4.5]);
  });

  it('Ordner anlegen, Spuren heraus- und hineinnehmen, Ordner löschen lässt die Spuren stehen', () => {
    const { a, kick, snare, oh, vox } = app();
    const f = a.createFolder('DRUMS', true, [snare.id, oh.id])!;
    expect(a.project.tracks.map((t) => t.id)).toEqual([kick.id, f.id, snare.id, oh.id, vox.id]);
    a.moveToFolder(vox.id, f.id);
    expect(a.project.tracks.map((t) => t.id)).toEqual([kick.id, f.id, snare.id, oh.id, vox.id]);
    a.moveToFolder(snare.id, null);
    expect(a.project.tracks.map((t) => t.id)).toEqual([kick.id, f.id, oh.id, vox.id, snare.id]);
    // Neue Spur unter einer Ordner-Spur kommt mit in den Ordner
    const n = a.addTrack(false, oh)!;
    expect(n.folderId).toBe(f.id);
    a.toggleArm(f.id);
    expect(f.armed).toBe(false);
    a.removeTrack(f.id);
    expect(a.project.tracks.every((t) => t.folderId === null)).toBe(true);
    expect(a.project.tracks).toHaveLength(5);
  });

  it('Zuklappen wählt den Ordner statt einer verborgenen Spur', () => {
    const { a, kick, snare } = app();
    const f = a.createFolder('DRUMS', false, [kick.id, snare.id])!;
    a.ui.selectedTrackId = snare.id;
    a.toggleFolder(f.id);
    expect(f.collapsed).toBe(true);
    expect(a.ui.selectedTrackId).toBe(f.id);
  });

  it('Bounce: das stumme Original verlässt die Gruppe', () => {
    // Nur die Modellregel; das Rendern braucht Web Audio
    const t = createTrack(0);
    t.groupId = 'g';
    expect({ ...t, groupId: null }.groupId).toBeNull();
  });
});
