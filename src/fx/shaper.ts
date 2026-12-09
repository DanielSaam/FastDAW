// Kennlinien für die Sättigungs-Module (WaveShaperNode). Reine Mathematik, damit testbar.
//
// Ein WaveShaper bildet nur Eingangswerte von -1 … +1 ab, alles darüber klebt am Rand der
// Kurve (harte Begrenzung). Darum wird vor dem Shaper durch HEADROOM geteilt und die Kurve
// deckt -HEADROOM … +HEADROOM ab: Pegel bis etwa +24 dB über Vollaussteuerung werden noch weich
// gesättigt statt hart abgeschnitten.

export const HEADROOM = 16;
/** Stützstellen; ungerade, damit 0 exakt auf einen Punkt fällt */
export const CURVE_POINTS = 4097;

/** Band-Sättigung: weiches tanh mit leichter Asymmetrie (geradzahlige Obertöne), Steigung 1 bei 0. */
export function tapeShape(u: number, bias = 0.15): number {
  const t = Math.tanh(bias);
  return (Math.tanh(u + bias) - t) / (1 - t * t);
}

/** Röhren-Sättigung: positive Halbwelle weich, negative begrenzt früher und härter. */
export function tubeShape(u: number): number {
  if (u >= 0) return Math.tanh(u);
  const k = 1.8;
  return Math.tanh(u * k) / k;
}

/** Tastet eine Kennlinie für den WaveShaper ab (Eingang -1 … +1 entspricht -HEADROOM … +HEADROOM). */
export function makeCurve(shape: (u: number) => number, points = CURVE_POINTS): Float32Array<ArrayBuffer> {
  const c = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const x = (i / (points - 1)) * 2 - 1;
    c[i] = shape(x * HEADROOM);
  }
  return c;
}

export function dbToLin(db: number): number {
  return Math.pow(10, db / 20);
}
