import { describe, expect, it } from 'vitest';
import { bpmFromLength, bpmFromName, guessMode, normalizeWarp, scaleClipTimes } from '../src/warp';
import { detectOnsets, stretch } from '../src/audio/stretch';
import { referencedIds } from '../src/storage/backup';
import { sessionAudioIds } from '../src/sessions';
import { createProject, createTrack, normalizeProject } from '../src/model';

const SR = 48000;

describe('bpmFromName', () => {
  it.each([
    ['Ghosthack - Drum Loop 120 BPM', 120],
    ['GHS_Top_Loop_128_Am', 128],
    ['bass 92bpm', 92],
    ['Pad Loop 87.5 BPM Cmin', 87.5],
    ['808 Loop 140', 140],
    ['Kick 01', null],
    ['Vocal 2024', null],
    ['BPM90 Perc', 90],
  ])('%s → %s', (name, bpm) => expect(bpmFromName(name)).toBe(bpm));
});

describe('bpmFromLength', () => {
  it('erkennt einen 2-Takt-Loop bei 120 BPM', () => {
    expect(bpmFromLength(4, 4, 120)).toEqual({ bpm: 120, bars: 2 });
  });
  it('wählt bei mehreren Kandidaten den, der dem Session-Tempo am nächsten liegt', () => {
    // 8 s: 4 Takte = 120, 2 Takte = 60 (zu langsam), 8 Takte = 240 (zu schnell)
    expect(bpmFromLength(8, 4, 100)?.bpm).toBe(120);
    // 6 s: 4 Takte = 160, 2 Takte = 80
    expect(bpmFromLength(6, 4, 90)?.bpm).toBe(80);
    expect(bpmFromLength(6, 4, 150)?.bpm).toBe(160);
  });
});

it('guessMode: Drums → BEATS, Rest → TONES', () => {
  expect(guessMode('Ghosthack Drum Loop 120')).toBe('beats');
  expect(guessMode('Top Loop 128')).toBe('beats');
  expect(guessMode('Pad Loop 90 Am')).toBe('tones');
});

it('scaleClipTimes skaliert Offset, Länge und Fades, Start nur auf Wunsch', () => {
  const c = { start: 4, offset: 1, duration: 2, fadeIn: 0.1, fadeOut: 0.2 };
  scaleClipTimes(c, 1.5, 10);
  expect(c).toEqual({ start: 4, offset: 1.5, duration: 3, fadeIn: expect.closeTo(0.15), fadeOut: expect.closeTo(0.3) });
  scaleClipTimes(c, 0.5, 10, true);
  expect(c.start).toBe(2);
  // nie länger als das Material
  const d = { start: 0, offset: 0, duration: 4 };
  scaleClipTimes(d, 1.2, 4.5);
  expect(d.duration).toBe(4.5);
});

it('normalizeWarp wirft Unsinn weg', () => {
  expect(normalizeWarp({ src: 'a', bpm: 120, mode: 'beats', at: 100 })).toEqual({ src: 'a', bpm: 120, mode: 'beats', at: 100 });
  expect(normalizeWarp({ src: 'a', bpm: 5, mode: 'beats', at: 100 })).toBeUndefined();
  expect(normalizeWarp({ bpm: 120, at: 100 })).toBeUndefined();
});

it('Original eines gewarpten Clips gilt als benutzt (Backup, Aufräumen)', () => {
  const p = createProject();
  const t = createTrack(0);
  t.clips.push({ id: 'c', bufferId: 'warped', name: 'x', start: 0, offset: 0, duration: 1, warp: { src: 'orig', bpm: 120, mode: 'tones', at: 100 } });
  p.tracks.push(t);
  expect([...referencedIds(p)].sort()).toEqual(['orig', 'warped']);
  expect([...sessionAudioIds(p)].sort()).toEqual(['orig', 'warped']);
  const back = normalizeProject(JSON.parse(JSON.stringify(p)));
  expect(back.tracks.find((x) => x.id === t.id)!.clips[0].warp).toEqual({ src: 'orig', bpm: 120, mode: 'tones', at: 100 });
});

/** Frequenz über Nulldurchgänge */
function freq(x: Float32Array, from: number, to: number): number {
  let n = 0;
  for (let i = from + 1; i < to; i++) if (x[i - 1] < 0 && x[i] >= 0) n++;
  return (n * SR) / (to - from);
}

function rms(x: Float32Array, from: number, to: number): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / (to - from));
}

describe('stretch (TONES)', () => {
  const sine = new Float32Array(SR * 2).map((_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR));
  for (const f of [0.8, 1.25, 1.5]) {
    it(`Faktor ${f}: Länge stimmt, Tonhöhe und Pegel bleiben`, () => {
      const [out] = stretch([sine], f, { mode: 'tones', sampleRate: SR });
      expect(out.length).toBe(Math.round(sine.length * f));
      expect(freq(out, 2000, out.length - 4000)).toBeCloseTo(440, -1);
      // Pegel gleichmäßig (kein Pumpen an den Fenstergrenzen)
      for (let a = 4800; a + 4800 < out.length - 4800; a += 4800) expect(rms(out, a, a + 4800)).toBeCloseTo(0.5 / Math.SQRT2, 1);
    });
  }
  it('Stereo: beide Kanäle gleich lang, Kanäle bleiben getrennt', () => {
    const r = sine.map((v) => v * 0.25);
    const [l, rr] = stretch([sine, r], 1.2, { mode: 'tones', sampleRate: SR });
    expect(rr.length).toBe(l.length);
    expect(rms(rr, 4800, 48000) / rms(l, 4800, 48000)).toBeCloseTo(0.25, 2);
  });
});

describe('stretch (BEATS)', () => {
  // Klick-Loop 120 BPM, 2 s: Anschläge auf jeder Viertel, dazwischen Stille
  const beat = SR / 2;
  const loop = new Float32Array(SR * 2);
  for (let b = 0; b < 4; b++) for (let i = 0; i < 2400; i++) loop[b * beat + i] = Math.sin((2 * Math.PI * 200 * i) / SR) * Math.exp(-i / 500);

  it('findet die Anschläge', () => {
    const on = detectOnsets(loop, SR);
    expect(on.length).toBe(4);
    on.slice(1).forEach((s, i) => expect(Math.abs(s - (i + 1) * beat)).toBeLessThan(300));
  });

  for (const f of [120 / 100, 120 / 140]) {
    it(`Faktor ${f.toFixed(3)}: Anschläge landen exakt im neuen Raster`, () => {
      const [out] = stretch([loop], f, { mode: 'beats', sampleRate: SR });
      expect(out.length).toBe(Math.round(loop.length * f));
      const newBeat = beat * f;
      // Spitze eines Anschlags liegt im Original so weit hinter seinem Beginn
      let pk = 0;
      for (let i = 1; i < 2400; i++) if (Math.abs(loop[i]) > Math.abs(loop[pk])) pk = i;
      for (let b = 0; b < 4; b++) {
        // Spitze des Anschlags innerhalb von gut 1 ms um die neue Position
        const at = Math.round(b * newBeat) + pk;
        let peak = 0;
        let where = 0;
        for (let i = at - 600; i < at + 600; i++) if (i >= 0 && Math.abs(out[i]) > peak) [peak, where] = [Math.abs(out[i]), i];
        expect(peak).toBeGreaterThan(0.6);
        expect(Math.abs(where - at)).toBeLessThan(60);
      }
      // Kein Echo des Anschlags in der Mitte zwischen zwei Schlägen
      const mid = Math.round(1.5 * newBeat);
      expect(rms(out, mid - 1000, mid + 1000)).toBeLessThan(0.01);
    });
  }
});
