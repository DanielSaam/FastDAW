// Aufnahmen in IndexedDB als 24-Bit-Ganzzahlen statt Float32: 25 % weniger Speicher. Der
// Rauschabstand von 24 Bit (144 dB) liegt weit unter allem Hörbaren und über dem jedes Mikrofons
// und Wandlers. Damit Bounces über 0 dBFS nicht abgeschnitten werden, wird je Kanal auf die
// Spitze skaliert, wenn sie über 1 liegt (scale), sonst bleibt der Pegel 1:1.

const FULL = 8388607;

export interface Packed24 {
  /** Faktor, mit dem die Ganzzahlen (−1 … +1) zurück auf den Originalpegel kommen */
  scale: number;
  /** 3 Bytes je Sample, little endian, Zweierkomplement */
  bytes: Uint8Array;
}

export function pack24(x: Float32Array): Packed24 {
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > peak && Number.isFinite(a)) peak = a;
  }
  const scale = peak > 1 ? peak : 1;
  const k = FULL / scale;
  const bytes = new Uint8Array(x.length * 3);
  for (let i = 0, o = 0; i < x.length; i++, o += 3) {
    const s = x[i];
    let v = Number.isFinite(s) ? Math.round(s * k) : 0;
    if (v > FULL) v = FULL;
    else if (v < -FULL) v = -FULL;
    bytes[o] = v & 0xff;
    bytes[o + 1] = (v >> 8) & 0xff;
    bytes[o + 2] = (v >> 16) & 0xff;
  }
  return { scale, bytes };
}

export function unpack24(p: Packed24): Float32Array<ArrayBuffer> {
  const { bytes } = p;
  const n = Math.floor(bytes.length / 3);
  const out = new Float32Array(n);
  const k = p.scale / FULL;
  for (let i = 0, o = 0; i < n; i++, o += 3) {
    // Byte 3 als Vorzeichen: (b2 << 24) >> 8 erweitert es auf 32 Bit
    const v = bytes[o] | (bytes[o + 1] << 8) | ((bytes[o + 2] << 24) >> 8);
    out[i] = v * k;
  }
  return out;
}
