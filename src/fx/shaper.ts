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

/**
 * Laufzeit (Samples) eines WaveShaperNode mit 4x Oversampling: Die Filter zum Hoch- und
 * Heruntertakten verzögern das Signal. In Chrome 192 Samples, gemessen bei 44,1, 48 und 96 kHz.
 * Andere Browser können abweichen, darum misst calibrateShaperLatency() einmal nach.
 */
let shaperLatency = 192;

export function shaperLatencyFrames(): number {
  return shaperLatency;
}

let calibrated: Promise<void> | null = null;

/** Misst die Laufzeit des Oversampling-Shapers im laufenden Browser (Impuls, offline). Einmalig. */
export function calibrateShaperLatency(): Promise<void> {
  calibrated ??= (async () => {
    if (typeof OfflineAudioContext === 'undefined') return;
    try {
      const sr = 48000;
      const len = 2048;
      const at = 256;
      const ctx = new OfflineAudioContext(1, len, sr);
      const buf = ctx.createBuffer(1, len, sr);
      buf.getChannelData(0)[at] = 0.5;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const shaper = ctx.createWaveShaper();
      shaper.curve = new Float32Array([-1, 0, 1]);
      shaper.oversample = '4x';
      src.connect(shaper).connect(ctx.destination);
      src.start();
      const d = (await ctx.startRendering()).getChannelData(0);
      let peak = 0;
      for (let i = 1; i < d.length; i++) if (Math.abs(d[i]) > Math.abs(d[peak])) peak = i;
      if (peak >= at && Math.abs(d[peak]) > 0.1) shaperLatency = peak - at;
    } catch {
      /* Messung nicht möglich: Chrome-Wert bleibt */
    }
  })();
  return calibrated;
}
