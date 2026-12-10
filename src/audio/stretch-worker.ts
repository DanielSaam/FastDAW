// Web Worker fürs Time-Stretching: rechnet abseits der Oberfläche (auf dem Handy dauert ein
// langer Clip sonst spürbar). Nachricht rein: Kanäle + Faktor + Modus, raus: gedehnte Kanäle.
import { type WarpMode, stretch } from './stretch';

interface Job {
  id: number;
  channels: Float32Array[];
  factor: number;
  mode: WarpMode;
  sampleRate: number;
}

self.onmessage = (e: MessageEvent<Job>) => {
  const { id, channels, factor, mode, sampleRate } = e.data;
  try {
    const out = stretch(channels, factor, { mode, sampleRate });
    (self as unknown as Worker).postMessage({ id, channels: out }, out.map((c) => c.buffer));
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: String(err) });
  }
};
