// Time-Stretch eines AudioBuffers im Web Worker (Fallback ohne Worker: direkt im Haupt-Thread).
import { type WarpMode, stretch } from './stretch';

let worker: Worker | null | undefined;
let nextId = 1;
const waiting = new Map<number, { resolve: (c: Float32Array[]) => void; reject: (e: Error) => void }>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL('./stretch-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; channels?: Float32Array[]; error?: string }>) => {
      const job = waiting.get(e.data.id);
      if (!job) return;
      waiting.delete(e.data.id);
      if (e.data.channels) job.resolve(e.data.channels);
      else job.reject(new Error(e.data.error ?? 'Stretch fehlgeschlagen'));
    };
    worker.onerror = () => {
      for (const j of waiting.values()) j.reject(new Error('Stretch-Worker abgestürzt'));
      waiting.clear();
      worker = null;
    };
  } catch {
    worker = null;
  }
  return worker;
}

/** Neuer Buffer, factor-mal so lang, gleiche Tonhöhe */
export async function stretchBuffer(buf: AudioBuffer, factor: number, mode: WarpMode): Promise<AudioBuffer> {
  const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c).slice());
  const sampleRate = buf.sampleRate;
  const w = getWorker();
  const out = w
    ? await new Promise<Float32Array[]>((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        w.postMessage({ id, channels, factor, mode, sampleRate }, channels.map((c) => c.buffer));
      })
    : stretch(channels, factor, { mode, sampleRate });
  const res = new AudioBuffer({ numberOfChannels: out.length, length: out[0].length, sampleRate });
  out.forEach((c, i) => res.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  return res;
}
