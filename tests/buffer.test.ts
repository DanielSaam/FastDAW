import { beforeEach, describe, expect, it } from 'vitest';
import { DropoutWatch, latencyHintFor, loadBufferSize, saveBufferSize, type PlaybackStats } from '../src/audio/buffer';

describe('Audio-Puffer', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
  });

  it('Standard ist klein (interactive), Wahl bleibt gespeichert', () => {
    expect(loadBufferSize()).toBe('small');
    expect(latencyHintFor('small')).toBe('interactive');
    saveBufferSize('large');
    expect(loadBufferSize()).toBe('large');
    expect(latencyHintFor('large')).toBe('playback');
  });

  it('ungültiger gespeicherter Wert fällt auf klein zurück', () => {
    localStorage.setItem('fastdaw.audioBuffer', 'riesig');
    expect(loadBufferSize()).toBe('small');
  });
});

describe('DropoutWatch', () => {
  it('zählt nur Aussetzer seit dem Start und meldet jeden nur einmal', () => {
    let s: PlaybackStats = { underrunEvents: 5, underrunDuration: 0.1 };
    const w = new DropoutWatch(() => s);
    w.start();
    expect(w.check()).toBe(0);
    s = { underrunEvents: 7, underrunDuration: 0.2 };
    expect(w.check()).toBe(2);
    expect(w.check()).toBe(0);
    s = { underrunEvents: 8, underrunDuration: 0.3 };
    expect(w.check()).toBe(1);
    expect(w.total).toBe(3);
    w.start();
    expect(w.total).toBe(0);
  });

  it('ohne playbackStats im Browser meldet er nichts', () => {
    const w = new DropoutWatch(() => null);
    w.start();
    expect(w.check()).toBe(0);
    expect(w.total).toBe(0);
  });
});
