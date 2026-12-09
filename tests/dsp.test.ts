import { describe, expect, it } from 'vitest';
import { beatInBar, concatChunks, detectLatency, firstBeatIndex, takeStart } from '../src/audio/dsp';

describe('concatChunks', () => {
  it('hängt Chunks in Reihenfolge aneinander', () => {
    const out = concatChunks([new Float32Array([1, 2]), new Float32Array([]), new Float32Array([3])]);
    expect(Array.from(out)).toEqual([1, 2, 3]);
  });
});

describe('takeStart', () => {
  it('zieht die Latenz ab und berücksichtigt den Worklet-Start', () => {
    // Wiedergabe ab 10 s startete bei Kontextzeit 2.0, erstes Sample kam bei 2.5, 100 ms Latenz
    expect(takeStart(10, 2.0, 2.5, 100)).toBeCloseTo(10.4);
  });
});

describe('detectLatency', () => {
  const sr = 8000;
  const interval = 0.4;
  const first = 1.0;
  const clicks = [1.1, 1.5, 1.9, 2.3, 2.7, 3.1];

  function loopback(delayMs: number, opts: { level?: number; jitterMs?: number[] } = {}): Float32Array {
    const s = new Float32Array(Math.ceil(3 * sr));
    clicks.forEach((t, i) => {
      const d = delayMs + (opts.jitterMs?.[i] ?? 0);
      const idx = Math.round((t - first + d / 1000) * sr);
      for (let k = 0; k < 40; k++) s[idx + k] = (opts.level ?? 0.5) * (k % 2 ? -1 : 1);
    });
    return s;
  }

  it('erkennt eine feste Verzögerung', () => {
    expect(detectLatency(loopback(85), sr, first, clicks, interval)).toBe(85);
  });

  it('nimmt den Median und ist robust gegen Ausreißer', () => {
    const s = loopback(120, { jitterMs: [0, 0, 150, 0, 2, -2] });
    expect(detectLatency(s, sr, first, clicks, interval)).toBe(120);
  });

  it('liefert null bei Stille', () => {
    expect(detectLatency(new Float32Array(3 * sr), sr, first, clicks, interval)).toBeNull();
  });

  it('liefert null, wenn zu wenige Klicks erkannt werden', () => {
    const s = loopback(50);
    s.fill(0, Math.round((1.4 - first) * sr)); // nur der erste Klick bleibt übrig
    expect(detectLatency(s, sr, first, clicks, interval)).toBeNull();
  });
});

describe('Metronom', () => {
  it('beginnt mit dem nächsten vollen Schlag', () => {
    expect(firstBeatIndex(0, 120)).toBe(0);
    expect(firstBeatIndex(0.5, 120)).toBe(1);
    expect(firstBeatIndex(0.6, 120)).toBe(2);
    expect(firstBeatIndex(-2, 120)).toBe(-4);
  });

  it('erkennt die Takt-Eins auch im Vorzähler (negative Schläge)', () => {
    expect([-4, -3, -2, -1, 0, 1, 4].map((b) => beatInBar(b, 4))).toEqual([0, 1, 2, 3, 0, 1, 0]);
    expect(beatInBar(-3, 3)).toBe(0);
  });
});
