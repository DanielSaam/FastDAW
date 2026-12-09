import { describe, expect, it } from 'vitest';
import { createProject, dbToGain, isAudible, projectLength } from '../src/model';
import { faderDbToPos, faderPosToDb, formatDb, visibleFaderMarks } from '../src/ui/controls';
import { encodeWav } from '../src/audio/export';

describe('Mix-Logik', () => {
  it('dbToGain', () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
    expect(dbToGain(-Infinity)).toBe(0);
    expect(dbToGain(-999)).toBe(0);
  });

  it('Solo schaltet alle anderen Spuren stumm, Mute gewinnt', () => {
    const p = createProject();
    const [a, b, c] = p.tracks;
    expect(isAudible(p, a)).toBe(true);
    b.solo = true;
    expect(isAudible(p, a)).toBe(false);
    expect(isAudible(p, b)).toBe(true);
    b.mute = true;
    expect(isAudible(p, b)).toBe(false);
    expect(isAudible(p, c)).toBe(false);
  });

  it('projectLength ist das Ende des letzten Clips', () => {
    const p = createProject();
    expect(projectLength(p)).toBe(0);
    p.tracks[1].clips.push({ id: 'x', bufferId: 'y', name: 'x', start: 3, offset: 0, duration: 2.5 });
    expect(projectLength(p)).toBe(5.5);
  });
});

describe('Fader-Kennlinie', () => {
  it('0 dB liegt bei 75 % Fader-Weg', () => {
    expect(faderDbToPos(0)).toBeCloseTo(0.75);
    expect(faderPosToDb(0.75)).toBeCloseTo(0);
  });

  it('Position ↔ dB ist umkehrbar', () => {
    for (const pos of [0.02, 0.1, 0.33, 0.5, 0.8, 0.95, 1]) {
      expect(faderDbToPos(faderPosToDb(pos))).toBeCloseTo(pos, 6);
    }
  });

  it('ganz unten ist -∞', () => {
    expect(faderPosToDb(0)).toBe(-Infinity);
    expect(formatDb(-Infinity)).toBe('-∞');
    expect(formatDb(3.04)).toBe('+3.0');
  });
});

describe('encodeWav', () => {
  it('schreibt einen gültigen 16-Bit-Stereo-Header und geclippte Samples', async () => {
    const l = new Float32Array([0, 1, -1, 2]);
    const r = new Float32Array([0.5, -0.5, 0, -2]);
    const blob = encodeWav({ numberOfChannels: 2, length: 4, sampleRate: 48000, getChannelData: (i) => (i ? r : l) });
    const v = new DataView(await blob.arrayBuffer());
    const str = (o: number) => String.fromCharCode(...new Uint8Array(v.buffer, o, 4));
    expect(str(0)).toBe('RIFF');
    expect(str(8)).toBe('WAVE');
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(48000);
    expect(v.getUint32(40, true)).toBe(16);
    const samples = Array.from({ length: 8 }, (_, i) => v.getInt16(44 + i * 2, true));
    expect(samples).toEqual([0, 16383, 32767, -16384, -32768, 0, 32767, -32768]);
  });
});

describe('Fader-Skala', () => {
  const dbs = [12, 6, 0, -5, -10, -20, -30, -40, -50, -Infinity];
  it('zeigt bei viel Platz alle Werte', () => {
    expect(visibleFaderMarks(dbs, 400).size).toBe(dbs.length);
  });
  it('dünnt bei kurzem Fader aus, ohne Überlappung, 0 dB bleibt', () => {
    for (const h of [40, 60, 90, 120]) {
      const v = [...visibleFaderMarks(dbs, h)].map((d) => faderDbToPos(d) * h).sort((a, b) => a - b);
      for (let i = 1; i < v.length; i++) expect(v[i] - v[i - 1]).toBeGreaterThanOrEqual(11);
      expect(visibleFaderMarks(dbs, h).has(0)).toBe(true);
    }
  });
});
