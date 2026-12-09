// Wellenform-Übersicht als Mipmap-Pyramide: Stufe 0 fasst je 256 Samples zu Min/Max zusammen,
// jede weitere Stufe 4 Blöcke der vorigen. Beim Zeichnen wird die gröbste Stufe gewählt, die
// noch feiner als ein Bildschirmpixel ist; so kostet ein Neuzeichnen nur O(Breite in Pixeln),
// egal wie weit herausgezoomt ist.

export interface PeakLevel {
  block: number;
  min: Float32Array;
  max: Float32Array;
}

export interface Peaks {
  sampleRate: number;
  length: number;
  levels: PeakLevel[];
}

const BASE_BLOCK = 256;
const FACTOR = 4;
const MIN_BLOCKS = 32;

export function computePeaks(channels: ArrayLike<number>[], sampleRate: number): Peaks {
  const length = channels[0]?.length ?? 0;
  const n = Math.ceil(length / BASE_BLOCK);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let c = 0; c < channels.length; c++) {
    const d = channels[c];
    for (let i = 0; i < n; i++) {
      let lo = min[i], hi = max[i];
      const end = Math.min(length, (i + 1) * BASE_BLOCK);
      for (let j = i * BASE_BLOCK; j < end; j++) {
        const v = d[j];
        if (v < lo) lo = v;
        else if (v > hi) hi = v;
      }
      min[i] = lo;
      max[i] = hi;
    }
  }
  const levels: PeakLevel[] = [{ block: BASE_BLOCK, min, max }];
  let prev = levels[0];
  while (prev.min.length > MIN_BLOCKS) {
    const m = Math.ceil(prev.min.length / FACTOR);
    const lmin = new Float32Array(m);
    const lmax = new Float32Array(m);
    for (let i = 0; i < m; i++) {
      let lo = 0, hi = 0;
      const end = Math.min(prev.min.length, (i + 1) * FACTOR);
      for (let j = i * FACTOR; j < end; j++) {
        if (prev.min[j] < lo) lo = prev.min[j];
        if (prev.max[j] > hi) hi = prev.max[j];
      }
      lmin[i] = lo;
      lmax[i] = hi;
    }
    prev = { block: prev.block * FACTOR, min: lmin, max: lmax };
    levels.push(prev);
  }
  return { sampleRate, length, levels };
}

/** Wählt die gröbste Stufe, deren Blöcke höchstens `samplesPerPx` Samples umfassen. */
export function levelFor(p: Peaks, samplesPerPx: number): PeakLevel {
  let best = p.levels[0];
  for (const l of p.levels) if (l.block <= samplesPerPx) best = l;
  return best;
}

/**
 * Min/Max-Werte für `width` Pixel ab Sample `firstSample`, je `samplesPerPx` Samples pro Pixel.
 * Ergebnis: [min0, max0, min1, max1, …]
 */
export function peakColumns(p: Peaks, firstSample: number, samplesPerPx: number, width: number): Float32Array {
  const out = new Float32Array(width * 2);
  const lvl = levelFor(p, samplesPerPx);
  const n = lvl.min.length;
  for (let x = 0; x < width; x++) {
    const a = Math.floor((firstSample + x * samplesPerPx) / lvl.block);
    const b = Math.max(a + 1, Math.floor((firstSample + (x + 1) * samplesPerPx) / lvl.block));
    let lo = 0, hi = 0;
    for (let i = Math.max(0, a); i < b && i < n; i++) {
      if (lvl.min[i] < lo) lo = lvl.min[i];
      if (lvl.max[i] > hi) hi = lvl.max[i];
    }
    out[x * 2] = lo;
    out[x * 2 + 1] = hi;
  }
  return out;
}

// Laufzeit-Cache: id des Audiobuffers → Peaks. Wird beim Start aus IndexedDB befüllt.
const cache = new Map<string, Peaks>();

export function getPeaks(id: string, buf: AudioBuffer): Peaks {
  let p = cache.get(id);
  if (!p) {
    const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
    p = computePeaks(channels, buf.sampleRate);
    cache.set(id, p);
  }
  return p;
}

export function cachedPeaks(id: string): Peaks | undefined {
  return cache.get(id);
}

export function setPeaks(id: string, p: Peaks): void {
  cache.set(id, p);
}

export function dropPeaks(keep: Set<string>): void {
  for (const id of [...cache.keys()]) if (!keep.has(id)) cache.delete(id);
}
