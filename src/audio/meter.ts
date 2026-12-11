// Spitzenwert seit der letzten Anzeige, lückenlos.
//
// Die Meter lasen bisher bei jedem Bild nur die letzten 512 bzw. 1024 Samples aus dem
// AnalyserNode (10,7 bzw. 21 ms bei 48 kHz). Bei 60 Bildern pro Sekunde (16,7 ms) fiel so ein Teil
// der Spitzen durch, bei 30 Bildern (33 ms, gedrosseltes Handy) mehr als ein Drittel. Kurze
// Übersteuerungen erreichten die Clip-LED dann gar nicht. Jetzt hält der Analyser 85 ms
// (METER_FFT) und gelesen wird genau der Abschnitt seit dem letzten Bild.

/** Fenster der Meter-Analyser (Samples): reicht bis hinunter zu etwa 12 Bildern pro Sekunde */
export const METER_FFT = 4096;

/** Was readPeak braucht (AnalyserNode, in Tests nachgebaut) */
export interface PeakSource {
  readonly fftSize: number;
  readonly context: { readonly currentTime: number; readonly sampleRate: number };
  getFloatTimeDomainData(array: Float32Array<ArrayBuffer>): void;
}

let scratch = new Float32Array(METER_FFT);
const lastRead = new WeakMap<PeakSource, number>();

/**
 * Größter Betrag seit dem letzten Aufruf für diesen Analyser (beim ersten Mal: ganzes Fenster).
 * Ein Block (128 Samples) Überlappung, weil die Kontextzeit in Blöcken springt.
 */
export function readPeak(a: PeakSource): number {
  const fft = a.fftSize;
  if (scratch.length < fft) scratch = new Float32Array(fft);
  const buf = scratch.subarray(0, fft);
  a.getFloatTimeDomainData(buf);
  const now = a.context.currentTime;
  const prev = lastRead.get(a);
  lastRead.set(a, now);
  let n = prev === undefined ? fft : Math.ceil((now - prev) * a.context.sampleRate) + 128;
  n = Math.max(128, Math.min(fft, n));
  let peak = 0;
  for (let i = fft - n; i < fft; i++) {
    const v = Math.abs(buf[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

/**
 * Liegt in den jüngsten ~10 ms noch Signal an (über -80 dBFS)? Liest nur, ohne die Zeitmarke von
 * readPeak zu verschieben, damit das Meter selbst keine Spitzen verpasst.
 */
export function hasSignal(a: PeakSource, threshold = 1e-4): boolean {
  const fft = a.fftSize;
  if (scratch.length < fft) scratch = new Float32Array(fft);
  const buf = scratch.subarray(0, fft);
  a.getFloatTimeDomainData(buf);
  for (let i = Math.max(0, fft - 512); i < fft; i++) if (Math.abs(buf[i]) > threshold) return true;
  return false;
}
