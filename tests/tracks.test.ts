import { describe, expect, it } from 'vitest';
import { MAX_TRACKS, TRACK_COLORS, TRACK_WARN, createProject, createTrack, nextTrackIndex, normalizeProject } from '../src/model';
import { decodeBackup, encodeBackup } from '../src/storage/backup';
import { createEq, eqFilters } from '../src/eq';
import { filterActive } from '../src/audio/eqchain';

describe('Spuren ohne festes 8er-Limit', () => {
  it('Warnschwelle liegt über 8, die technische Grenze weit darüber', () => {
    expect(TRACK_WARN).toBeGreaterThan(8);
    expect(MAX_TRACKS).toBeGreaterThanOrEqual(TRACK_WARN * 2);
  });

  it('nächster Name zählt weiter und überspringt belegte Namen', () => {
    const p = createProject();
    expect(nextTrackIndex(p.tracks)).toBe(4);
    p.tracks.push(createTrack(4));
    expect(p.tracks[4].name).toBe('Audio 5');
    // Spur 2 gelöscht: neue Spur heißt nicht doppelt "Audio 5"
    p.tracks.splice(1, 1);
    expect(nextTrackIndex(p.tracks)).toBe(5);
  });

  it('Farben wiederholen sich jenseits von 8 Spuren', () => {
    expect(createTrack(8).color).toBe(TRACK_COLORS[0]);
    expect(createTrack(13).color).toBe(TRACK_COLORS[5]);
  });

  it('32 Spuren überstehen Laden (normalizeProject) und Backup', async () => {
    const p = createProject();
    p.tracks = Array.from({ length: 32 }, (_, i) => createTrack(i));
    p.tracks[31].eq.bands[0].gain = 5;
    p.tracks[20].comp.on = true;
    const loaded = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(loaded.tracks).toHaveLength(32);
    const back = await decodeBackup(encodeBackup(p, []));
    expect(back.project.tracks).toHaveLength(32);
    expect(back.project.tracks.map((t) => t.name)).toEqual(p.tracks.map((t) => t.name));
    expect(back.project.tracks[31].eq.bands[0].gain).toBe(5);
    expect(back.project.tracks[20].comp.on).toBe(true);
  });
});

describe('EQ rechnet nur aktive Filter', () => {
  it('flacher EQ: kein Filter aktiv', () => {
    const eq = createEq();
    expect(eqFilters(eq).filter((s, i) => filterActive(eq, s, i))).toHaveLength(0);
  });

  it('Hochpass und Bänder ungleich 0 dB sind aktiv', () => {
    const eq = createEq();
    eq.hpf = 80;
    eq.bands[2].gain = -2;
    const active = eqFilters(eq)
      .map((s, i) => (filterActive(eq, s, i) ? i : -1))
      .filter((i) => i >= 0);
    expect(active).toEqual([0, 3]);
  });
});
