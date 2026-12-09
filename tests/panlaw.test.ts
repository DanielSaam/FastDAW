import { describe, expect, it } from 'vitest';
import { panCurve, panGain } from '../src/audio/panner';
import { type Project, PAN_LAW, createProject, createTrack, inferStereo, legacyStereoIds, normalizeProject } from '../src/model';
import { VOL_MAX, VOL_MIN } from '../src/automation';

const db = (g: number) => 20 * Math.log10(g);

describe('-3-dB-Pan-Law der Mono-Spuren', () => {
  it('Mitte je Seite -3 dB, ganz außen 0 dB bzw. nichts', () => {
    expect(db(panGain(0, -1))).toBeCloseTo(-3.01, 2);
    expect(db(panGain(0, 1))).toBeCloseTo(-3.01, 2);
    expect(panGain(1, 1)).toBeCloseTo(1, 9);
    expect(panGain(1, -1)).toBe(0);
    expect(panGain(-1, -1)).toBeCloseTo(1, 9);
    expect(panGain(-1, 1)).toBe(0);
  });

  it('Leistung bleibt an jeder Stelle gleich', () => {
    for (let p = -1; p <= 1; p += 0.1) expect(panGain(p, -1) ** 2 + panGain(p, 1) ** 2).toBeCloseTo(1, 9);
  });

  it('Kennlinie für den WaveShaper: Mitte = 0,707', () => {
    const l = panCurve(-1, 5);
    expect(l[2]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(l[0]).toBeCloseTo(1, 6);
    expect(l[4]).toBe(0);
  });
});

/** Gespeicherte Session aus der Zeit vor der Pan-Law (ohne panLaw-Feld) */
function oldSession(): Project {
  const p = createProject();
  delete p.panLaw;
  p.tracks = [createTrack(0), createTrack(1, true), createTrack(2), createTrack(3)];
  p.tracks[0].volumeDb = -6;
  p.tracks[0].auto.volume = [
    { t: 0, v: -10 },
    { t: 1, v: VOL_MIN },
    { t: 2, v: 11 },
  ];
  p.tracks[1].volumeDb = -6;
  p.tracks[2].volumeDb = VOL_MIN;
  p.tracks[3].volumeDb = 10.5;
  return JSON.parse(JSON.stringify(p));
}

describe('Migration alter Sessions auf die -3-dB-Pan-Law', () => {
  it('neue Sessions tragen die aktuelle Pan-Law und werden nicht verschoben', () => {
    const p = createProject();
    p.tracks[0].volumeDb = -6;
    const n = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(n.panLaw).toBe(PAN_LAW);
    expect(n.tracks[0].volumeDb).toBe(-6);
  });

  it('hebt Fader und Volume-Automation von Mono-Spuren um 3 dB, Stereo-Spuren bleiben', () => {
    const n = normalizeProject(oldSession());
    expect(n.panLaw).toBe(PAN_LAW);
    expect(n.tracks[0].volumeDb).toBe(-3);
    expect(n.tracks[0].auto.volume.map((p) => p.v)).toEqual([-7, VOL_MIN, VOL_MAX]);
    expect(n.tracks[1].volumeDb).toBe(-6);
    // −∞ bleibt −∞, oben bei +12 dB begrenzt
    expect(n.tracks[2].volumeDb).toBe(VOL_MIN);
    expect(n.tracks[3].volumeDb).toBe(VOL_MAX);
  });

  it('läuft nur einmal: gespeichert und wieder geladen bleibt der Pegel', () => {
    const once = normalizeProject(oldSession());
    const twice = normalizeProject(JSON.parse(JSON.stringify(once)));
    expect(twice.tracks[0].volumeDb).toBe(once.tracks[0].volumeDb);
  });

  it('Ordner werden nicht verschoben', () => {
    const old = oldSession();
    old.tracks.push({ ...createTrack(4), kind: 'folder', bus: true, volumeDb: -2 });
    const n = normalizeProject(old);
    expect(n.tracks[4].volumeDb).toBe(-2);
  });

  it('ganz alte Spur ohne stereo-Feld, die sich als Stereo herausstellt, behält ihren alten Pegel', () => {
    const old = oldSession();
    old.tracks[0].clips = [{ id: 'c', bufferId: 'b', name: 'c', start: 0, offset: 0, duration: 1 }];
    delete (old.tracks[0] as { stereo?: boolean }).stereo;
    const ids = legacyStereoIds(old);
    const n = normalizeProject(old);
    expect(n.tracks[0].volumeDb).toBe(-3);
    inferStereo(n, ids, () => 2);
    expect(n.tracks[0].stereo).toBe(true);
    expect(n.tracks[0].volumeDb).toBe(-6);
    expect(n.tracks[0].auto.volume[0].v).toBe(-10);
  });
});
