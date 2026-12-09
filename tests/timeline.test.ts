import { describe, expect, it } from 'vitest';
import { createProject, normalizeProject, type Project } from '../src/model';
import {
  adjacentLocation,
  createMarker,
  createSection,
  cycleColor,
  firstSegment,
  formatBBT,
  loopStartPosition,
  markerNear,
  nextMarkerName,
  nextSegment,
  normalizeRange,
  positionAt,
  SECTION_COLORS,
  sectionAt,
  sectionColor,
} from '../src/timeline';

describe('Loop-Bereich', () => {
  it('normalizeRange ordnet, begrenzt auf 0 und verwirft zu kurze Bereiche', () => {
    expect(normalizeRange(4, 2)).toEqual({ start: 2, end: 4 });
    expect(normalizeRange(-1, 2)).toEqual({ start: 0, end: 2 });
    expect(normalizeRange(3, 3.01)).toBeNull();
  });

  it('Loop Playback startet am Loop-Anfang, außer der Cursor steht im Loop', () => {
    const loop = { start: 4, end: 8 };
    expect(loopStartPosition(0, loop)).toBe(4);
    expect(loopStartPosition(9, loop)).toBe(4);
    expect(loopStartPosition(5, loop)).toBe(5);
    expect(loopStartPosition(8, loop)).toBe(4);
  });

  it('Segmente: Durchläufe schließen lückenlos aneinander an', () => {
    const loop = { start: 4, end: 8 };
    const a = firstSegment(6, 10, loop);
    expect(a).toEqual({ from: 6, to: 8, at: 10 });
    const b = nextSegment(a, loop);
    expect(b).toEqual({ from: 4, to: 8, at: 12 });
    const c = nextSegment(b, loop);
    expect(c.at).toBe(16);
    expect(firstSegment(3, 0, null).to).toBe(Infinity);
  });

  it('Position springt am Loop-Ende zurück an den Anfang', () => {
    const loop = { start: 4, end: 8 };
    const a = firstSegment(6, 10, loop);
    const b = nextSegment(a, loop);
    const segs = [a, b];
    expect(positionAt(segs, 9)).toBe(6); // vor dem Start: Startposition
    expect(positionAt(segs, 11)).toBe(7);
    expect(positionAt(segs, 12)).toBe(4);
    expect(positionAt(segs, 13.5)).toBe(5.5);
    // Noch nicht geplantes Folgesegment: am Ende stehen bleiben statt weiterzulaufen
    expect(positionAt(segs, 20)).toBe(8);
  });
});

describe('Marker und Abschnitte', () => {
  it('Marker bekommen fortlaufende, freie Namen', () => {
    const a = createMarker([], 1);
    expect(a.name).toBe('Marker 1');
    const b = createMarker([a], 2);
    expect(b.name).toBe('Marker 2');
    expect(nextMarkerName([{ ...a, name: 'Marker 2' }])).toBe('Marker 3');
    expect(createMarker([], -3).time).toBe(0);
  });

  it('markerNear findet den nächsten Marker im Fangbereich', () => {
    const ms = [createMarker([], 1), { ...createMarker([], 1.3), name: 'b' }];
    expect(markerNear(ms, 1.2, 0.25)?.name).toBe('b');
    expect(markerNear(ms, 2, 0.25)).toBeUndefined();
  });

  it('Abschnitte: bekannte Songteile haben feste Farben, sonst reihum', () => {
    expect(sectionColor('Refrain', [])).toBe(sectionColor('chorus', []));
    expect(sectionColor('Intro', [])).not.toBe(sectionColor('Refrain', []));
    expect(SECTION_COLORS).toContain(sectionColor('Irgendwas', []));
    expect(cycleColor(SECTION_COLORS[SECTION_COLORS.length - 1])).toBe(SECTION_COLORS[0]);
  });

  it('sectionAt: bei Überlappung gewinnt der innere Abschnitt', () => {
    const outer = createSection([], 'Strophe', { start: 0, end: 10 });
    const inner = createSection([outer], 'Solo', { start: 4, end: 6 });
    expect(sectionAt([outer, inner], 5)?.name).toBe('Solo');
    expect(sectionAt([outer, inner], 2)?.name).toBe('Strophe');
    expect(sectionAt([outer, inner], 10)).toBeUndefined();
  });

  it('adjacentLocation springt zum nächsten/vorigen Marker oder Abschnittsanfang', () => {
    const ms = [createMarker([], 2), createMarker([], 9)];
    const ss = [createSection([], 'Refrain', { start: 5, end: 8 })];
    expect(adjacentLocation(ms, ss, 0, 1)).toBe(2);
    expect(adjacentLocation(ms, ss, 2, 1)).toBe(5);
    expect(adjacentLocation(ms, ss, 6, -1)).toBe(5);
    expect(adjacentLocation(ms, ss, 9, 1)).toBeNull();
  });

  it('formatBBT zeigt Takt|Schlag|Tick ohne Rundungsfehler', () => {
    expect(formatBBT(0, 120, 4)).toBe('1|1|000');
    expect(formatBBT(2, 120, 4)).toBe('2|1|000');
    expect(formatBBT(2.25, 120, 4)).toBe('2|1|480');
    expect(formatBBT(1.9999999, 120, 4)).toBe('2|1|000');
  });
});

describe('Session-Daten', () => {
  it('alte Sessions ohne Timeline-Daten bekommen leere Standardwerte', () => {
    const old = createProject() as Partial<Project>;
    delete old.markers;
    delete old.sections;
    delete old.loop;
    delete old.loopOn;
    delete old.punch;
    const p = normalizeProject(old as Project);
    expect(p.markers).toEqual([]);
    expect(p.sections).toEqual([]);
    expect(p.loop).toBeNull();
    expect(p.loopOn).toBe(false);
    expect(p.punch).toBe(false);
  });

  it('ungültige Werte werden bereinigt, gültige bleiben erhalten (JSON-Roundtrip wie im Backup)', () => {
    const p = createProject();
    p.loop = { start: 2, end: 6 };
    p.loopOn = true;
    p.markers = [createMarker([], 3)];
    p.sections = [createSection([], 'Intro', { start: 0, end: 4 })];
    const back = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(back.loop).toEqual({ start: 2, end: 6 });
    expect(back.loopOn).toBe(true);
    expect(back.markers).toEqual(p.markers);
    expect(back.sections).toEqual(p.sections);

    const bad = JSON.parse(JSON.stringify(p));
    bad.loop = { start: 'x', end: 3 };
    bad.markers = [{ id: 'a', name: 'ok', time: 1 }, { name: 'kaputt' }, null];
    bad.sections = [{ id: 's', name: 'leer', start: 3, end: 3, color: '#fff' }, { id: 't', name: 'T', start: 5, end: 1, color: 'rot' }];
    const fixed = normalizeProject(bad);
    expect(fixed.loop).toBeNull();
    expect(fixed.loopOn).toBe(false);
    expect(fixed.markers.map((m) => m.name)).toEqual(['ok']);
    expect(fixed.sections).toHaveLength(1);
    expect(fixed.sections[0]).toMatchObject({ start: 1, end: 5 });
    expect(fixed.sections[0].color).toMatch(/^#[0-9a-f]{6}$/i);
  });
});
