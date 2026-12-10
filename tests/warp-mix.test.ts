import { expect, it } from 'vitest';
import { stretch } from '../src/audio/stretch';

const SR = 48000;

it('BEATS: Bass unter den Drums bleibt ohne Löcher an den Schnitten', () => {
  const beat = SR / 2;
  const x = new Float32Array(SR * 2).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 110 * i) / SR));
  for (let b = 0; b < 4; b++) for (let i = 0; i < 2400; i++) x[b * beat + i] += Math.sin((2 * Math.PI * 1800 * i) / SR) * Math.exp(-i / 300);
  for (const f of [1.2, 0.85]) {
    const [out] = stretch([x], f, { mode: 'beats', sampleRate: SR });
    // Pegel in 5-ms-Fenstern ausserhalb der Anschläge: nie unter 70 % des Basspegels
    const w = 240;
    let min = Infinity;
    for (let a = 0; a + w < out.length - 4800; a += w) {
      const phase = (a / (beat * f)) % 1;
      if (phase < 0.08) continue;
      let s = 0;
      for (let i = a; i < a + w; i++) s += out[i] * out[i];
      min = Math.min(min, Math.sqrt(s / w));
    }
    expect(min).toBeGreaterThan(0.7 * (0.3 / Math.SQRT2));
  }
});
