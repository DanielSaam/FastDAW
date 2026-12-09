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
  const l = new Float32Array([0, 1, -1, 2]);
  const r = new Float32Array([0.5, -0.5, 0, -2]);
  const buf = { numberOfChannels: 2, length: 4, sampleRate: 48000, getChannelData: (i: number) => (i ? r : l) };
  const view = async (b: Blob) => new DataView(await b.arrayBuffer());
  const str = (v: DataView, o: number) => String.fromCharCode(...new Uint8Array(v.buffer, o, 4));

  it('16 Bit: gültiger Header, geclippte Samples (Dither hier ausgeschaltet)', async () => {
    const v = await view(encodeWav(buf, { bits: 16, random: () => 0.5 }));
    expect(str(v, 0)).toBe('RIFF');
    expect(str(v, 8)).toBe('WAVE');
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(48000);
    expect(v.getUint16(34, true)).toBe(16);
    expect(v.getUint32(40, true)).toBe(16);
    const samples = Array.from({ length: 8 }, (_, i) => v.getInt16(44 + i * 2, true));
    expect(samples).toEqual([0, 16384, 32767, -16383, -32767, 0, 32767, -32768]);
  });

  it('16 Bit mit TPDF-Dither: höchstens ±1 LSB, im Mittel unverzerrt', async () => {
    const n = 20000;
    const x = new Float32Array(n).fill(0.3 / 32767);
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const v = await view(encodeWav({ numberOfChannels: 1, length: n, sampleRate: 48000, getChannelData: () => x }, { random }));
    let sum = 0;
    const seen = new Set<number>();
    for (let i = 0; i < n; i++) {
      const s = v.getInt16(44 + i * 2, true);
      seen.add(s);
      sum += s;
    }
    // Ohne Dither würde 0,3 LSB immer zu 0 gerundet; mit Dither stimmt der Mittelwert
    expect(sum / n).toBeCloseTo(0.3, 1);
    expect([...seen].every((s) => s >= -1 && s <= 2)).toBe(true);
  });

  it('24 Bit: drei Bytes je Sample, volle Auflösung', async () => {
    const v = await view(encodeWav(buf, { bits: 24 }));
    expect(v.getUint16(20, true)).toBe(1);
    expect(v.getUint16(34, true)).toBe(24);
    expect(v.getUint32(40, true)).toBe(4 * 2 * 3);
    const s24 = (i: number) => {
      const o = 44 + i * 3;
      const u = v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getUint8(o + 2) << 16);
      return u & 0x800000 ? u - 0x1000000 : u;
    };
    expect(Array.from({ length: 8 }, (_, i) => s24(i))).toEqual([0, 4194304, 8388607, -4194303, -8388607, 0, 8388607, -8388608]);
  });

  it('32 Bit Float: IEEE-Format mit fact-Chunk, Werte unverändert (auch über 0 dBFS)', async () => {
    const v = await view(encodeWav(buf, { bits: 32 }));
    expect(v.getUint16(20, true)).toBe(3);
    expect(v.getUint16(34, true)).toBe(32);
    expect(str(v, 38)).toBe('fact');
    expect(v.getUint32(46, true)).toBe(4);
    expect(str(v, 50)).toBe('data');
    expect(v.getUint32(54, true)).toBe(32);
    expect(Array.from({ length: 8 }, (_, i) => v.getFloat32(58 + i * 4, true))).toEqual([0, 0.5, 1, -0.5, -1, 0, 2, -2]);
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
