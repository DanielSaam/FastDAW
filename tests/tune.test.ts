import { describe, expect, it } from 'vitest';
import {
  PitchTuneDsp,
  TUNE_LATENCY,
  chooseTarget,
  decodeTune,
  encodeTune,
  midiOf,
  nearestNote,
  noteName,
  scaleMask,
  yinPeriod,
} from '../src/audio/tunedsp';
import { createUnit, defaultParams, fxDef } from '../src/fx/registry';

const SR = 48000;

/** Stimmähnlicher Ton: Grundton + 7 Obertöne; f kann eine Funktion der Zeit sein */
function voice(f: number | ((t: number) => number), seconds: number, amp = 0.3): Float32Array {
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const hz = typeof f === 'number' ? f : f(i / SR);
    ph += (2 * Math.PI * hz) / SR;
    let v = 0;
    for (let k = 1; k <= 8; k++) v += Math.sin(k * ph) / k;
    x[i] = amp * v * 0.6;
  }
  return x;
}

function run(dsp: PitchTuneDsp, x: Float32Array): Float32Array {
  const l = x.slice();
  for (let o = 0; o < l.length; o += 128) {
    const b = l.subarray(o, Math.min(l.length, o + 128));
    dsp.process(b, b, b.length);
  }
  return l;
}

function make(p: Record<string, number> = {}): PitchTuneDsp {
  const d = new PitchTuneDsp(SR);
  d.set({ ...defaultParams(fxDef('tune')!), ...p });
  d.reset();
  return d;
}

/** Mittlere Tonhöhe (MIDI) in einem Abschnitt, über mehrere YIN-Fenster */
function pitchAt(x: Float32Array, from: number, to: number): number {
  const w = 1200;
  const maxLag = 800;
  const diff = new Float32Array(maxLag + 2);
  const ms: number[] = [];
  for (let s = Math.round(from * SR); s + w + maxLag < to * SR; s += 600) {
    const p = yinPeriod(x.subarray(s, s + w + maxLag + 1), w, 30, maxLag, diff);
    if (p > 0) ms.push(midiOf(SR / p));
  }
  ms.sort((a, b) => a - b);
  return ms[Math.floor(ms.length / 2)];
}

const rms = (x: Float32Array, from: number, to: number) => {
  let s = 0;
  const a = Math.round(from * SR);
  const b = Math.round(to * SR);
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / (b - a));
};

describe('Skalen und Zielnote', () => {
  it('C-Dur kennt nur die weißen Tasten, A-Moll dieselben', () => {
    const cdur = scaleMask(0, 1);
    expect(cdur.map((b, i) => (b ? i : -1)).filter((i) => i >= 0)).toEqual([0, 2, 4, 5, 7, 9, 11]);
    expect(scaleMask(9, 2)).toEqual(cdur);
    expect(scaleMask(0, 0).every(Boolean)).toBe(true);
  });

  it('nächste erlaubte Note', () => {
    const cdur = scaleMask(0, 1);
    expect(nearestNote(61.2, cdur)).toBe(62); // Cis eher D
    expect(nearestNote(60.8, cdur)).toBe(60); // knapp über der Mitte: C
    expect(nearestNote(66.3, scaleMask(0, 0))).toBe(66);
  });

  it('Hysterese: an der Grenze bleibt die alte Note', () => {
    const chrom = scaleMask(0, 0);
    expect(chooseTarget(60.55, 60, chrom)).toBe(60);
    expect(chooseTarget(60.65, 60, chrom)).toBe(61);
  });

  it('Anzeige-Wert hin und zurück', () => {
    expect(decodeTune(encodeTune(57, -34))).toEqual({ note: 57, cents: -34 });
    expect(decodeTune(encodeTune(64, 250))).toEqual({ note: 64, cents: 99 });
    expect(decodeTune(0)).toBeNull();
    expect(noteName(57)).toBe('A3');
    expect(noteName(71)).toBe('H4');
  });
});

describe('PITCH TUNE DSP', () => {
  it('zieht einen zu hohen Ton hart auf die Note (RETUNE 0)', () => {
    const f = 220 * Math.pow(2, 0.4 / 12); // A3 + 40 Cent
    const y = run(make({ speed: 0 }), voice(f, 1.5));
    expect(pitchAt(y, 0.6, 1.4)).toBeCloseTo(57, 1);
  });

  it('zieht einen zu tiefen Männerton hoch', () => {
    const f = 110 * Math.pow(2, -0.35 / 12);
    const y = run(make({ speed: 0 }), voice(f, 1.5));
    expect(pitchAt(y, 0.6, 1.4)).toBeCloseTo(45, 1);
  });

  it('rastet in der Skala ein: Cis in C-Dur wird D', () => {
    const f = 440 * Math.pow(2, (61.3 - 69) / 12);
    const y = run(make({ speed: 0, key: 0, scale: 1 }), voice(f, 1.5));
    expect(pitchAt(y, 0.6, 1.4)).toBeCloseTo(62, 1);
  });

  it('unruhiger Tonanfang hält keine falsche Note fest', () => {
    // Erst 30 ms knapp über der Mitte zu A♯, dann 45 Cent über A: Ziel muss A bleiben
    const hz = (t: number) => 440 * Math.pow(2, (t < 0.03 ? 0.65 : 0.45) / 12);
    const d = make({ speed: 0 });
    const y = run(d, voice(hz, 1));
    expect(decodeTune(d.readout)?.note).toBe(69);
    expect(pitchAt(y, 0.5, 0.95)).toBeCloseTo(69, 1);
  });

  it('langsames RETUNE korrigiert erst nach und nach', () => {
    const f = 220 * Math.pow(2, 0.4 / 12);
    const y = run(make({ speed: 400 }), voice(f, 2));
    const early = pitchAt(y, 0.05, 0.15);
    const late = pitchAt(y, 1.6, 1.95);
    expect(early).toBeGreaterThan(57.25);
    expect(late).toBeLessThan(57.1);
  });

  it('lässt sauberen Ton und Pegel in Ruhe', () => {
    const x = voice(220, 1);
    const y = run(make({ speed: 0 }), x);
    expect(pitchAt(y, 0.3, 0.9)).toBeCloseTo(57, 1);
    expect(rms(y, 0.3, 0.9) / rms(x, 0.3, 0.9)).toBeCloseTo(1, 1);
  });

  it('Rauschen (Konsonanten) läuft nur verzögert durch', () => {
    let seed = 3;
    const x = new Float32Array(SR);
    for (let i = 0; i < x.length; i++) {
      seed = (seed * 16807) % 2147483647;
      x[i] = 0.2 * (seed / 2147483647 - 0.5);
    }
    const y = run(make({ speed: 0 }), x);
    for (let i = 20000; i < 20100; i++) expect(y[i]).toBeCloseTo(x[i - TUNE_LATENCY], 5);
  });

  it('meldet Zielnote und Korrektur für die Anzeige', () => {
    const d = make({ speed: 0 });
    const f = 220 * Math.pow(2, 0.3 / 12);
    run(d, voice(f, 0.5));
    const r = decodeTune(d.readout);
    expect(r?.note).toBe(57);
    expect(r?.cents).toBeGreaterThan(-40);
    expect(r?.cents).toBeLessThan(-20);
  });

  it('Modul im Rack: Grundstellung chromatisch, Tonart C', () => {
    const u = createUnit('tune');
    expect(u.params).toMatchObject({ key: 0, scale: 0 });
    expect(fxDef('tune')!.latency!(u.params)).toBe(TUNE_LATENCY);
  });
});
