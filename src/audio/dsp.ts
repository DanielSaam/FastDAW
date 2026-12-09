// Reine Rechenfunktionen der Audio-Engine (ohne AudioContext), damit sie testbar sind.

/** Hängt die Chunks aus dem Recorder-Worklet zu einem durchgehenden Signal zusammen. */
export function concatChunks(chunks: Float32Array[]): Float32Array<ArrayBuffer> {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/**
 * Timeline-Position (s) des ersten aufgenommenen Samples.
 * Das erste Sample kam zur Kontextzeit firstSampleTime an. Gehört hat der Musiker zu dem
 * Zeitpunkt aber Audio, das um die Roundtrip-Latenz früher abgespielt wurde.
 */
export function takeStart(playStartPos: number, playStartCtxTime: number, firstSampleTime: number, latencyMs: number): number {
  return playStartPos + (firstSampleTime - playStartCtxTime) - latencyMs / 1000;
}

/**
 * Wertet eine Loopback-Aufnahme aus: Für jeden gespielten Klick (Kontextzeit in s) wird der
 * erste Pegel über 40 % des Spitzenwerts gesucht. Ergebnis: Median der Verzögerungen in ms,
 * oder null bei zu leiser Aufnahme bzw. zu wenigen erkannten Klicks.
 */
export function detectLatency(
  samples: Float32Array,
  sampleRate: number,
  firstSampleTime: number,
  clickTimes: number[],
  interval: number,
): number | null {
  let peak = 0;
  for (const v of samples) peak = Math.max(peak, Math.abs(v));
  if (peak < 0.02) return null;
  const thr = peak * 0.4;
  const delays: number[] = [];
  for (const t of clickTimes) {
    const from = Math.max(0, Math.floor((t - firstSampleTime) * sampleRate));
    const to = Math.min(samples.length, from + Math.floor(interval * 0.9 * sampleRate));
    for (let i = from; i < to; i++) {
      if (Math.abs(samples[i]) > thr) {
        delays.push((i / sampleRate + firstSampleTime - t) * 1000);
        break;
      }
    }
  }
  if (delays.length < 3) return null;
  delays.sort((a, b) => a - b);
  return Math.round(delays[Math.floor(delays.length / 2)]);
}

/** Index des ersten Metronom-Schlags ab Timeline-Position `from`. */
export function firstBeatIndex(from: number, bpm: number): number {
  return Math.ceil(from / (60 / bpm) - 1e-6) + 0; // + 0 macht aus -0 eine 0
}

/** Position eines Schlags im Takt (0 = Takt-Eins), auch für negative Indizes beim Vorzähler. */
export function beatInBar(beatIndex: number, beatsPerBar: number): number {
  return ((beatIndex % beatsPerBar) + beatsPerBar) % beatsPerBar;
}
