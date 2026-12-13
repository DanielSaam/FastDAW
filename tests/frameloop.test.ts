import { describe, expect, it } from 'vitest';
import { FrameLoop, QUIET_MS } from '../src/ui/frameloop';
import { hasSignal } from '../src/audio/meter';

function harness(busy: () => boolean) {
  let now = 0;
  let pending: ((t: number) => void) | null = null;
  let frames = 0;
  const loop = new FrameLoop(
    () => frames++,
    busy,
    () => now,
    (cb) => {
      pending = cb;
    },
  );
  /** Bilder im 16-ms-Takt laufen lassen, bis die Schleife schläft oder ms vergangen sind */
  const run = (ms: number) => {
    const end = now + ms;
    while (pending && now < end) {
      now += 16;
      const cb = pending;
      pending = null;
      cb(now);
    }
  };
  return { loop, run, frames: () => frames, sleeping: () => pending === null };
}

describe('FrameLoop', () => {
  it('schläft QUIET_MS nach dem Wecken ein', () => {
    const h = harness(() => false);
    h.loop.wake();
    h.run(QUIET_MS - 100);
    expect(h.sleeping()).toBe(false);
    h.run(1000);
    expect(h.sleeping()).toBe(true);
    expect(h.loop.isRunning).toBe(false);
    const n = h.frames();
    h.run(5000);
    expect(h.frames()).toBe(n);
  });

  it('läuft, solange etwas zu tun ist, und zählt die Ruhezeit ab dem Ende', () => {
    let busy = true;
    const h = harness(() => busy);
    h.loop.wake();
    h.run(20_000);
    expect(h.sleeping()).toBe(false);
    busy = false;
    h.run(QUIET_MS - 100);
    expect(h.sleeping()).toBe(false);
    h.run(500);
    expect(h.sleeping()).toBe(true);
  });

  it('erneutes Wecken startet keine zweite Schleife', () => {
    const h = harness(() => false);
    h.loop.wake();
    h.loop.wake();
    h.run(160);
    expect(h.frames()).toBe(10);
  });
});

describe('hasSignal', () => {
  const src = (data: Float32Array) => ({
    fftSize: data.length,
    context: { currentTime: 0, sampleRate: 48000 },
    getFloatTimeDomainData: (a: Float32Array) => a.set(data),
  });
  it('erkennt Signal nur in den jüngsten Samples', () => {
    const d = new Float32Array(4096);
    expect(hasSignal(src(d))).toBe(false);
    d[0] = 0.5;
    expect(hasSignal(src(d))).toBe(false);
    d[4000] = 0.001;
    expect(hasSignal(src(d))).toBe(true);
  });

  it('läuft weiter, wenn ein Bild einen Fehler wirft (sonst stünde alles bis zum Neuladen)', () => {
    let now = 0;
    let pending: ((t: number) => void) | null = null;
    let frames = 0;
    const errors: unknown[] = [];
    const loop = new FrameLoop(
      () => {
        frames++;
        if (frames === 2) throw new Error('kaputt');
      },
      () => true,
      () => now,
      (cb) => {
        pending = cb;
      },
    );
    loop.onError = (e) => errors.push(e);
    loop.wake();
    for (let i = 0; i < 5 && pending; i++) {
      now += 16;
      const cb: (t: number) => void = pending;
      pending = null;
      cb(now);
    }
    expect(frames).toBe(5);
    expect(errors).toHaveLength(1);
    expect(loop.isRunning).toBe(true);
  });
});
