import { describe, expect, it } from 'vitest';
import { resample } from '../src/audio/resample';

/** Rest nach bester Sinus-Anpassung (dB relativ zum Signal) und Pegel des angepassten Sinus (dB) */
function fit(y: Float32Array, f: number, sr: number, from: number, to: number): { residualDb: number; levelDb: number } {
  let ss = 0, sc = 0, cc = 0, ys = 0, yc = 0;
  for (let i = from; i < to; i++) {
    const a = (2 * Math.PI * f * i) / sr, S = Math.sin(a), C = Math.cos(a);
    ss += S * S; cc += C * C; sc += S * C; ys += y[i] * S; yc += y[i] * C;
  }
  const det = ss * cc - sc * sc, A = (ys * cc - yc * sc) / det, B = (yc * ss - ys * sc) / det;
  let e = 0, pw = 0;
  for (let i = from; i < to; i++) {
    const a = (2 * Math.PI * f * i) / sr, v = A * Math.sin(a) + B * Math.cos(a);
    e += (y[i] - v) ** 2; pw += v * v;
  }
  return { residualDb: 10 * Math.log10(e / pw), levelDb: 10 * Math.log10((pw / (to - from)) * 2) };
}

function sine(f: number, sr: number, n: number): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * f * i) / sr);
  return x;
}

describe('Abtastraten-Umrechnung', () => {
  it('44,1 → 48 kHz: sauber bis 15 kHz (Chrome linear: -11 dB Rest, -3,4 dB Pegel)', async () => {
    for (const f of [1000, 10000, 15000, 19000]) {
      const y = await resample(sine(f, 44100, 44100), 44100, 48000);
      expect(y.length).toBe(48000);
      const r = fit(y, f, 48000, 2000, 46000);
      expect(r.residualDb).toBeLessThan(-80);
      expect(r.levelDb).toBeCloseTo(20 * Math.log10(0.5), 1);
    }
  });

  it('48 → 44,1 kHz: Inhalt über der neuen Nyquist-Grenze wird unterdrückt statt gespiegelt', async () => {
    const y = await resample(sine(23500, 48000, 48000), 48000, 44100);
    let p = 0;
    for (let i = 2000; i < y.length - 2000; i++) p = Math.max(p, Math.abs(y[i]));
    expect(20 * Math.log10(p / 0.5)).toBeLessThan(-60);
    const ok = await resample(sine(5000, 48000, 48000), 48000, 44100);
    expect(fit(ok, 5000, 44100, 2000, 42000).residualDb).toBeLessThan(-80);
  });

  it('keine Verschiebung: ein Impuls bleibt an seiner Zeitposition', async () => {
    const x = new Float32Array(4410);
    x[2205] = 1;
    const y = await resample(x, 44100, 48000);
    let at = 0;
    for (let i = 0; i < y.length; i++) if (y[i] > y[at]) at = i;
    expect(Math.abs(at - 2400)).toBeLessThanOrEqual(1);
  });

  it('auch krumme Verhältnisse und in kleinen Stücken (Thread-Freigabe)', async () => {
    const y = await resample(sine(1000, 44100, 22050), 44100, 47999, 1000);
    expect(y.length).toBe(Math.round((22050 * 47999) / 44100));
    expect(fit(y, 1000, 47999, 2000, y.length - 2000).residualDb).toBeLessThan(-70);
  });
});
