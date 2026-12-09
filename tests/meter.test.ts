import { describe, expect, it } from 'vitest';
import { METER_FFT, type PeakSource, readPeak } from '../src/audio/meter';

/** Nachgebauter Analyser über einem langen Signal: liefert die letzten fftSize Samples bis "jetzt" */
function fakeAnalyser(signal: Float32Array, sr: number, fft: number) {
  const ctx = { currentTime: 0, sampleRate: sr };
  const a: PeakSource = {
    fftSize: fft,
    context: ctx,
    getFloatTimeDomainData(out) {
      const end = Math.round(ctx.currentTime * sr);
      for (let i = 0; i < fft; i++) out[i] = signal[end - fft + i] ?? 0;
    },
  };
  return { a, ctx };
}

describe('Pegelmeter: Spitze seit dem letzten Bild', () => {
  const sr = 48000;
  // Kurze Klicks (1 Sample) alle 37 ms, sonst Stille
  const n = sr * 4;
  const sig = new Float32Array(n);
  const clicks: number[] = [];
  for (let i = 1000; i < n - 1000; i += Math.round(0.037 * sr)) {
    sig[i] = 0.9;
    clicks.push(i);
  }

  /** Liest bei fps Bildern pro Sekunde; zählt Bilder mit Spitze und gefundene Klicks */
  function run(fps: number, read: (a: PeakSource) => number, fft: number): number {
    const { a, ctx } = fakeAnalyser(sig, sr, fft);
    let found = 0, prevEnd = 0;
    for (let t = 1 / fps; t < n / sr; t += 1 / fps) {
      // Kontextzeit springt in Blöcken zu 128 Samples
      ctx.currentTime = (Math.floor((t * sr) / 128) * 128) / sr;
      const end = Math.round(ctx.currentTime * sr);
      const p = read(a);
      if (p > 0.5) found += clicks.filter((c) => c >= prevEnd && c < end).length > 0 ? 1 : 0;
      prevEnd = end;
    }
    return found;
  }

  /** Wie bisher: nur die letzten 512 Samples */
  const old = (a: PeakSource) => {
    const d = new Float32Array(512);
    const full = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(full);
    d.set(full.subarray(a.fftSize - 512));
    return d.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  };

  /** Bilder, in deren Zeitraum ein Klick lag */
  function framesWithClick(fps: number): number {
    let k = 0, prevEnd = 0;
    for (let t = 1 / fps; t < n / sr; t += 1 / fps) {
      const end = Math.floor((t * sr) / 128) * 128;
      if (clicks.some((c) => c >= prevEnd && c < end)) k++;
      prevEnd = end;
    }
    return k;
  }

  it('verpasst bei 60 und 30 Bildern pro Sekunde keine Spitze', () => {
    for (const fps of [60, 30, 15]) {
      expect(run(fps, readPeak, METER_FFT)).toBe(framesWithClick(fps));
    }
  });

  it('der alte Weg (letzte 512 Samples) verpasste die meisten', () => {
    expect(run(30, old, 1024)).toBeLessThan(framesWithClick(30) * 0.5);
  });
});
