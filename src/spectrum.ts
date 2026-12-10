// Spektrum der Summe für Anzeige und Mastering-Assistent (reine Rechnung, ohne Web Audio).

/** Stützstellen der Spektrum-Anzeige (20 Hz … 20 kHz, logarithmisch) */
export const SPEC_POINTS = 200;
/** Neigung (dB/Oktave), um die ausgewogene Musik im Leistungsspektrum je Bin zu den Höhen abfällt */
export const SPEC_TILT = 4.5;
/** Untere Grenze der Stützstelle i (Hz), 20 Hz … 20 kHz logarithmisch */
export function specFreq(i: number): number {
  return 20 * Math.pow(1000, i / SPEC_POINTS);
}

/** Spektrum an SPEC_POINTS log. Frequenzen: je Stützstelle die mittlere Leistung der FFT-Bins im Bereich (dB) */
export function spectrumPoints(x: Float32Array, sr: number): Float32Array {
  const mags = spectrumDb(x);
  const bin = sr / x.length;
  const out = new Float32Array(SPEC_POINTS);
  for (let i = 0; i < SPEC_POINTS; i++) {
    const f0 = specFreq(i);
    const f1 = specFreq(i + 1);
    const a = Math.max(1, Math.floor(f0 / bin));
    const b = Math.min(mags.length - 1, Math.max(a, Math.floor(f1 / bin)));
    let p = 0;
    for (let k = a; k <= b; k++) p += Math.pow(10, mags[k] / 10);
    out[i] = Math.max(-180, 10 * Math.log10(p / (b - a + 1) + 1e-30));
  }
  return out;
}

const fftCache = new Map<number, { win: Float32Array; re: Float64Array; im: Float64Array }>();

/** Betragsspektrum in dBFS (Hann-Fenster), n/2 Werte */
export function spectrumDb(x: Float32Array): Float32Array {
  const n = x.length;
  let c = fftCache.get(n);
  if (!c) {
    const win = new Float32Array(n);
    for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    c = { win, re: new Float64Array(n), im: new Float64Array(n) };
    fftCache.set(n, c);
  }
  const { win, re, im } = c;
  for (let i = 0; i < n; i++) {
    re[i] = x[i] * win[i];
    im[i] = 0;
  }
  // Bit-Umkehr
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len;
    const wr = Math.cos(a);
    const wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j];
        const ui = im[i + j];
        const vr = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci;
        const vi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr;
        re[i + j] = ur + vr;
        im[i + j] = ui + vi;
        re[i + j + len / 2] = ur - vr;
        im[i + j + len / 2] = ui - vi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
  const out = new Float32Array(n / 2);
  // Normierung: Sinus 0 dBFS ≈ 0 dB (Hann-Fenster: Summe n/2)
  const norm = 2 / (n / 2);
  for (let i = 0; i < n / 2; i++) {
    const mag = Math.hypot(re[i], im[i]) * norm;
    out[i] = mag > 1e-9 ? 20 * Math.log10(mag) : -180;
  }
  return out;
}
