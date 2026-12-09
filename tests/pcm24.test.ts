import { beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { pack24, unpack24 } from '../src/storage/pcm24';
import * as db from '../src/storage/db';

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe('24-Bit-Speicher', () => {
  it('Hin und zurück: Fehler unter einem 24-Bit-Schritt', () => {
    let seed = 3;
    const x = new Float32Array(10000).map(() => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1);
    const y = unpack24(pack24(x));
    expect(y.length).toBe(x.length);
    let err = 0;
    for (let i = 0; i < x.length; i++) err = Math.max(err, Math.abs(x[i] - y[i]));
    expect(err).toBeLessThanOrEqual(1 / 8388607);
  });

  it('Vollausschlag und negative Werte exakt, 3 Bytes je Sample', () => {
    const p = pack24(new Float32Array([1, -1, 0, 0.5, -0.5]));
    expect(p.bytes.length).toBe(15);
    expect(p.scale).toBe(1);
    expect(Array.from(unpack24(p))).toEqual([1, -1, 0, 0.5, -0.5].map((v) => Math.fround(Math.round(v * 8388607) / 8388607)));
  });

  it('über 0 dBFS (lauter Bounce): wird skaliert statt abgeschnitten', () => {
    const x = new Float32Array([0, 2.5, -1.25, 0.001]);
    const p = pack24(x);
    expect(p.scale).toBeCloseTo(2.5, 6);
    const y = unpack24(p);
    for (let i = 0; i < x.length; i++) expect(y[i]).toBeCloseTo(x[i], 6);
  });

  it('NaN und Unendlich werden zu Stille statt den Kanal zu zerstören', () => {
    const y = unpack24(pack24(new Float32Array([NaN, Infinity, 0.25])));
    expect(Array.from(y.subarray(0, 2))).toEqual([0, 0]);
    expect(y[2]).toBeCloseTo(0.25, 6);
  });
});

/** AudioBuffer gibt es in Node nicht: schlanker Ersatz für toAudioBuffer */
class FakeAudioBuffer {
  readonly length: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  private data: Float32Array[];
  constructor(o: { length: number; numberOfChannels: number; sampleRate: number }) {
    this.length = o.length;
    this.numberOfChannels = o.numberOfChannels;
    this.sampleRate = o.sampleRate;
    this.data = Array.from({ length: o.numberOfChannels }, () => new Float32Array(o.length));
  }
  copyToChannel(src: Float32Array, c: number): void {
    this.data[c].set(src);
  }
  getChannelData(c: number): Float32Array {
    return this.data[c];
  }
}

describe('IndexedDB: Audio als 24 Bit, alte Float32-Einträge lesbar', () => {
  beforeEach(() => {
    (globalThis as { AudioBuffer?: unknown }).AudioBuffer ??= FakeAudioBuffer;
    db.resetConnection();
    globalThis.indexedDB = new IDBFactory();
  });

  it('speichert neu als 24 Bit und liest es zurück', async () => {
    const ch = new Float32Array(48000).map((_, i) => 0.5 * Math.sin(i / 10));
    await db.saveAudioData({ id: 'a', sampleRate: 48000, channels: [ch] });
    const d = await wrap(indexedDB.open('fastdaw'));
    const raw = await wrap(d.transaction('audio').objectStore('audio').get('a'));
    d.close();
    expect(raw.format).toBe('i24');
    expect(raw.channels24[0].bytes.byteLength).toBe(48000 * 3);
    const buf = (await db.loadAudio('a'))!;
    expect(buf.sampleRate).toBe(48000);
    const y = buf.getChannelData(0);
    for (let i = 0; i < ch.length; i += 997) expect(y[i]).toBeCloseTo(ch[i], 6);
  }, 10000);

  it('liest ältere Float32-Einträge unverändert', async () => {
    await db.loadAudio('nichts');
    const d = await wrap(indexedDB.open('fastdaw'));
    const tx = d.transaction('audio', 'readwrite');
    tx.objectStore('audio').put({ id: 'old', sampleRate: 44100, channels: [new Float32Array([0.1, -0.2, 0.3])] });
    await new Promise((r) => (tx.oncomplete = r));
    d.close();
    db.resetConnection();
    const buf = (await db.loadAudio('old'))!;
    expect(buf.sampleRate).toBe(44100);
    expect(Array.from(buf.getChannelData(0))).toEqual([0.1, -0.2, 0.3].map(Math.fround));
  }, 10000);
});
