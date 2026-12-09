import { describe, expect, it } from 'vitest';
import { computePeaks, levelFor, peakColumns } from '../src/audio/peaks';

function signal(n: number): Float32Array {
  return Float32Array.from({ length: n }, (_, i) => Math.sin(i / 50) * (i / n));
}

/** Referenz: Min/Max direkt aus den Samples */
function bruteForce(d: Float32Array, from: number, to: number): [number, number] {
  let lo = 0, hi = 0;
  for (let i = from; i < to; i++) {
    lo = Math.min(lo, d[i]);
    hi = Math.max(hi, d[i]);
  }
  return [lo, hi];
}

describe('Peak-Pyramide', () => {
  const d = signal(1_000_000);
  const p = computePeaks([d], 48000);

  it('baut Stufen mit Faktor 4 bis zu einer kleinen Restgröße', () => {
    expect(p.levels[0].block).toBe(256);
    expect(p.levels[1].block).toBe(1024);
    expect(p.levels.at(-1)!.min.length).toBeLessThanOrEqual(32);
    expect(p.length).toBe(1_000_000);
  });

  it('jede Stufe stimmt mit den Rohdaten überein', () => {
    for (const l of p.levels) {
      for (const i of [0, 3, Math.floor(l.min.length / 2), l.min.length - 1]) {
        const [lo, hi] = bruteForce(d, i * l.block, Math.min(d.length, (i + 1) * l.block));
        expect(l.min[i]).toBeCloseTo(lo, 6);
        expect(l.max[i]).toBeCloseTo(hi, 6);
      }
    }
  });

  it('wählt die gröbste Stufe, die noch fein genug ist', () => {
    expect(levelFor(p, 100).block).toBe(256);
    expect(levelFor(p, 5000).block).toBe(4096);
    expect(levelFor(p, 1e9).block).toBe(p.levels.at(-1)!.block);
  });

  it('peakColumns umfasst die echten Spitzen jeder Spalte', () => {
    const spp = 4096;
    const cols = peakColumns(p, 8192, spp, 100);
    for (const x of [0, 17, 99]) {
      const [lo, hi] = bruteForce(d, 8192 + x * spp, 8192 + (x + 1) * spp);
      expect(cols[x * 2]).toBeCloseTo(lo, 6);
      expect(cols[x * 2 + 1]).toBeCloseTo(hi, 6);
    }
  });

  it('mischt Stereo-Kanäle zu einer gemeinsamen Hüllkurve', () => {
    const l = new Float32Array(512).fill(0.2);
    const r = new Float32Array(512).fill(-0.7);
    const sp = computePeaks([l, r], 44100);
    expect(sp.levels[0].min[0]).toBeCloseTo(-0.7);
    expect(sp.levels[0].max[0]).toBeCloseTo(0.2);
  });

  it('kommt mit leerem Audio klar', () => {
    const e = computePeaks([new Float32Array(0)], 48000);
    expect(peakColumns(e, 0, 100, 3)).toEqual(new Float32Array(6));
  });
});
