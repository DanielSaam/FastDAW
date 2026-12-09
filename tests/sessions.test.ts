import { describe, expect, it } from 'vitest';
import { createProject } from '../src/model';
import { type SessionInfo, audioToKeep, copyName, formatLength, formatSaved, mostRecent, sortSessions, summarize, uniqueName } from '../src/sessions';

function info(id: string, name: string, savedAt: number, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { id, name, savedAt, tracks: 4, length: 0, bytes: 0, ...extra };
}

describe('Sessions', () => {
  it('fasst eine Session für den Browser zusammen (geteilte Aufnahmen nur einmal)', () => {
    const p = createProject();
    p.name = 'Song';
    p.tracks[0].clips.push({ id: 'c1', bufferId: 'a', name: 'x', start: 2, offset: 0, duration: 3 });
    p.tracks[1].clips.push({ id: 'c2', bufferId: 'a', name: 'y', start: 10, offset: 0, duration: 5 });
    p.tracks[2].clips.push({ id: 'c3', bufferId: 'b', name: 'z', start: 0, offset: 0, duration: 1 });
    const s = summarize(p, 1234, (id) => (id === 'a' ? 1000 : 10));
    expect(s).toEqual({ id: p.id, name: 'Song', savedAt: 1234, tracks: 4, length: 15, bytes: 1010 });
  });

  it('behält Aufnahmen, die irgendeine Session oder die offene braucht', () => {
    const a = createProject();
    const b = createProject();
    a.tracks[0].clips.push({ id: 'c', bufferId: 'shared', name: '', start: 0, offset: 0, duration: 1 });
    b.tracks[0].clips.push({ id: 'c', bufferId: 'shared', name: '', start: 0, offset: 0, duration: 1 });
    b.tracks[1].clips.push({ id: 'd', bufferId: 'onlyB', name: '', start: 0, offset: 0, duration: 1 });
    expect([...audioToKeep([a], ['undo'])].sort()).toEqual(['shared', 'undo']);
    expect([...audioToKeep([a, b])].sort()).toEqual(['onlyB', 'shared']);
  });

  it('vergibt eindeutige Namen', () => {
    expect(uniqueName('Song', [])).toBe('Song');
    expect(uniqueName('Song', ['song'])).toBe('Song 2');
    expect(uniqueName('Song', ['Song', 'Song 2'])).toBe('Song 3');
    expect(uniqueName('Song 2', ['Song', 'Song 2'])).toBe('Song 3');
    expect(uniqueName('  ', [])).toBe('Session');
    expect(uniqueName('x'.repeat(60), ['x'.repeat(40)])).toHaveLength(40);
    expect(copyName('Song', ['Song'])).toBe('Song Kopie');
    expect(copyName('Song Kopie', ['Song', 'Song Kopie'])).toBe('Song Kopie 2');
  });

  it('sortiert nach Spalte und findet die zuletzt gespeicherte', () => {
    const list = [info('1', 'b', 10, { bytes: 5 }), info('2', 'A', 30, { bytes: 1 }), info('3', 'c', 20, { bytes: 9 })];
    expect(sortSessions(list, 'savedAt', false).map((s) => s.id)).toEqual(['2', '3', '1']);
    expect(sortSessions(list, 'name', true).map((s) => s.id)).toEqual(['2', '1', '3']);
    expect(sortSessions(list, 'bytes', false).map((s) => s.id)).toEqual(['3', '1', '2']);
    expect(mostRecent(list)?.id).toBe('2');
    expect(mostRecent(list, '2')?.id).toBe('3');
    expect(mostRecent([])).toBeNull();
  });

  it('formatiert Datum und Länge', () => {
    const now = new Date(2026, 11, 9, 20, 0).getTime();
    expect(formatSaved(new Date(2026, 11, 9, 19, 5).getTime(), now)).toBe('Heute 19:05');
    expect(formatSaved(new Date(2026, 11, 8, 8, 15).getTime(), now)).toBe('Gestern 08:15');
    expect(formatSaved(new Date(2026, 10, 1, 8, 15).getTime(), now)).toBe('01.11.26 08:15');
    expect(formatSaved(0, now)).toBe('—');
    expect(formatLength(0)).toBe('0:00');
    expect(formatLength(125.4)).toBe('2:05');
  });
});
