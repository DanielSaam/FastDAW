import { describe, expect, it } from 'vitest';
import { balanceCurve, balanceGain } from '../src/audio/panner';
import { isDualMono, tailLength, trackSpan } from '../src/audio/export';
import { bounceTarget, suffixName } from '../src/bounce';
import { audibleStatic } from '../src/automation';
import { mixTail, returnActive } from '../src/auxsend';
import { History } from '../src/history';
import { type Clip, type Project, createProject, createTrack, inferStereo, isAudible, legacyStereoIds, normalizeProject, projectLength, visibleTracks } from '../src/model';
import { createUnit } from '../src/fx/registry';

const clip = (id: string, bufferId: string, start = 0, duration = 2): Clip => ({ id, bufferId, name: id, start, offset: 0, duration });

describe('Balance (Pan einer Stereo-Spur)', () => {
  it('Mitte lässt beide Seiten unverändert', () => {
    expect(balanceGain(0, -1)).toBe(1);
    expect(balanceGain(0, 1)).toBe(1);
  });

  it('nach rechts wird links leiser, rechts bleibt', () => {
    expect(balanceGain(1, -1)).toBeCloseTo(0, 6);
    expect(balanceGain(1, 1)).toBe(1);
    expect(balanceGain(0.5, -1)).toBeCloseTo(Math.SQRT1_2, 6);
    expect(balanceGain(-1, 1)).toBeCloseTo(0, 6);
    expect(balanceGain(-1, -1)).toBe(1);
  });

  it('Kennlinie für den WaveShaper deckt -1 … +1 ab, Mitte = 1', () => {
    const l = balanceCurve(-1, 5);
    expect(Array.from(l).map((v) => +v.toFixed(3))).toEqual([1, 1, 1, 0.707, 0]);
    const r = balanceCurve(1, 5);
    expect(r[0]).toBeCloseTo(0, 6);
    expect(r[2]).toBe(1);
  });
});

describe('Stereo-Spuren im Modell', () => {
  it('neue Spuren sind mono, auf Wunsch stereo', () => {
    expect(createTrack(0).stereo).toBe(false);
    expect(createTrack(0, true).stereo).toBe(true);
    expect(createTrack(0).hidden).toBe(false);
  });

  it('alte Sessions bekommen stereo/hidden ergänzt', () => {
    const p = createProject();
    const raw = JSON.parse(JSON.stringify(p)) as Project;
    for (const t of raw.tracks) {
      delete (t as Partial<typeof t>).stereo;
      delete (t as Partial<typeof t>).hidden;
    }
    expect(legacyStereoIds(raw)).toHaveLength(4);
    const n = normalizeProject(raw);
    expect(n.tracks.every((t) => t.stereo === false && t.hidden === false)).toBe(true);
    expect(legacyStereoIds(p)).toHaveLength(0);
  });

  it('alte Spuren mit Stereo-Aufnahmen werden Stereo-Spuren', () => {
    const p = createProject();
    p.tracks[0].clips = [clip('a', 'st')];
    p.tracks[1].clips = [clip('b', 'mo')];
    p.tracks[2].clips = [clip('c', 'st')];
    const ch = (id: string) => (id === 'st' ? 2 : 1);
    // Spur 3 ist keine alte Spur: bleibt, wie sie gespeichert war
    expect(inferStereo(p, [p.tracks[0].id, p.tracks[1].id], ch)).toBe(true);
    expect(p.tracks.map((t) => t.stereo)).toEqual([true, false, false, false]);
    expect(inferStereo(p, [p.tracks[0].id], ch)).toBe(false);
  });

  it('Mono/Stereo ist ein Undo-Schritt', () => {
    let p = createProject();
    const h = new History(p);
    p.tracks[1].stereo = true;
    expect(h.commit(p)).toBe(true);
    p = h.undo(p)!;
    expect(p.tracks[1].stereo).toBe(false);
  });
});

describe('Ausgeblendete (inaktive) Spuren', () => {
  it('spielen nicht, zählen nicht für Solo, Sends und Länge', () => {
    const p = createProject();
    const [a, b] = p.tracks;
    a.clips = [clip('a', 'x', 0, 10)];
    b.clips = [clip('b', 'y', 0, 2)];
    a.hidden = true;
    a.solo = true;
    expect(visibleTracks(p)).toHaveLength(3);
    expect(isAudible(p, a)).toBe(false);
    expect(audibleStatic(p, a)).toBe(false);
    // Solo einer ausgeblendeten Spur macht die anderen nicht stumm
    expect(audibleStatic(p, b)).toBe(true);
    expect(projectLength(p)).toBe(2);
    a.sends[0].level = 0;
    expect(returnActive(p.tracks, p.returns, 0)).toBe(false);
    a.fx = [createUnit('reverb')];
    expect(mixTail(p)).toBe(0);
  });

  it('auch mit Mute-Automation bleibt eine ausgeblendete Spur stumm', () => {
    const p = createProject();
    const a = p.tracks[0];
    a.hidden = true;
    a.mute = true;
    a.auto.mode = 'read';
    a.auto.mute = [{ t: 0, v: 0 }];
    expect(audibleStatic(p, a)).toBe(false);
  });
});

describe('Bounce in Place', () => {
  it('Bereich vom ersten bis zum letzten Clip', () => {
    expect(trackSpan({ clips: [] })).toBeNull();
    expect(trackSpan({ clips: [clip('a', 'x', 4, 2), clip('b', 'x', 1, 1), clip('c', 'x', 8, 3)] })).toEqual({ start: 1, end: 11 });
  });

  it('pre Fader: Kette flach, Fader, Pan und Automation bleiben', () => {
    const t = createTrack(0);
    t.volumeDb = -4;
    t.pan = 0.3;
    t.eq.bands[0].gain = 6;
    t.comp.on = true;
    t.fx = [createUnit('tape')];
    t.auto.volume = [{ t: 0, v: -3 }];
    t.sends[0].level = -10;
    t.clips = [clip('a', 'x', 2)];
    const b = bounceTarget(t, 'buf', { duration: 5, numberOfChannels: 1 }, 2, false);
    expect(b.stereo).toBe(false);
    expect(b.volumeDb).toBe(-4);
    expect(b.pan).toBe(0.3);
    expect(b.auto.volume).toEqual([{ t: 0, v: -3 }]);
    expect(b.eq.bands[0].gain).toBe(0);
    expect(b.comp.on).toBe(false);
    expect(b.fx).toEqual([]);
    expect(b.sends[0].level).toBe(-10);
    expect(b.clips).toHaveLength(1);
    expect(b.clips[0]).toMatchObject({ bufferId: 'buf', start: 2, offset: 0, duration: 5 });
    // Original unverändert
    expect(t.fx).toHaveLength(1);
    expect(t.eq.bands[0].gain).toBe(6);
  });

  it('pre Fader mit Stereo-Effekt: Ergebnis wird Stereo-Spur', () => {
    const t = createTrack(0);
    t.clips = [clip('a', 'x')];
    expect(bounceTarget(t, 'buf', { duration: 2, numberOfChannels: 2 }, 0, false).stereo).toBe(true);
  });

  it('post Fader: Fader, Pan und Mute eingerechnet, Send-Automation bleibt', () => {
    const t = createTrack(0);
    t.volumeDb = -8;
    t.pan = -0.5;
    t.auto.mode = 'read';
    t.auto.volume = [{ t: 0, v: -3 }];
    t.auto.pan = [{ t: 0, v: 0.2 }];
    t.auto.mute = [{ t: 1, v: 1 }];
    t.auto.sendA = [{ t: 0, v: -6 }];
    t.clips = [clip('a', 'x')];
    // auch ein Mono-Ergebnis (Pan Mitte) wird eine Stereo-Spur, sonst käme das Mono-Pan-Gesetz doppelt
    const b = bounceTarget(t, 'buf', { duration: 2, numberOfChannels: 1 }, 0, true);
    expect(b.stereo).toBe(true);
    expect(b.volumeDb).toBe(0);
    expect(b.pan).toBe(0);
    expect(b.auto.volume).toEqual([]);
    expect(b.auto.pan).toEqual([]);
    expect(b.auto.mute).toEqual([]);
    expect(b.auto.sendA).toEqual([{ t: 0, v: -6 }]);
    expect(b.auto.mode).toBe('read');
  });

  it('Namen passen auf den Scribble-Strip', () => {
    expect(suffixName('Gitarre', 'BNC')).toBe('Gitarre BNC');
    expect(suffixName('Lead Vocals 2', 'ORIG').length).toBeLessThanOrEqual(12);
  });

  it('Mono-Erkennung und Ausklang kürzen', () => {
    const a = new Float32Array([0.1, 0.2, 0, 0]);
    expect(isDualMono([a, a.slice()])).toBe(true);
    expect(isDualMono([a, new Float32Array([0.1, 0.25, 0, 0])])).toBe(false);
    const tail = new Float32Array([1, 0, 0.5, 0, 0, 0]);
    expect(tailLength([tail], 1)).toBe(3);
    expect(tailLength([new Float32Array(6)], 4)).toBe(4);
  });
});
