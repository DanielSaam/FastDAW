import { describe, expect, it } from 'vitest';
import { DENOISE_LATENCY, DN_BANDS, DenoiseDsp, bandEdges, profileKey } from '../src/audio/denoisedsp';

const SR = 48000;
const BLOCK = 128;

let seed = 1;
function rnd(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return (seed / 2147483648) * 2 - 1;
}

/** Leicht gefärbtes Rauschen (wie Mikro-Rauschen + Raum), RMS etwa amp */
function noise(n: number, amp: number): Float32Array {
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const w = rnd();
    lp = 0.9 * lp + 0.1 * w;
    out[i] = amp * (0.8 * w * 1.7 + 2 * lp);
  }
  return out;
}

function run(dsp: DenoiseDsp, l: Float32Array, r: Float32Array | null = null): void {
  for (let o = 0; o + BLOCK <= l.length; o += BLOCK) {
    const lb = l.subarray(o, o + BLOCK);
    dsp.process(lb, r ? r.subarray(o, o + BLOCK) : lb, BLOCK);
  }
}

const rms = (a: Float32Array, from = 0, to = a.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i] * a[i];
  return Math.sqrt(s / (to - from));
};
const db = (x: number) => 20 * Math.log10(x);

describe('DENOISER', () => {
  it('Bänder decken alle Bins ab und wachsen nach oben', () => {
    const e = bandEdges();
    expect(e).toHaveLength(DN_BANDS + 1);
    expect(e[0]).toBe(0);
    expect(e[DN_BANDS]).toBe(513);
    for (let k = 0; k < DN_BANDS; k++) expect(e[k + 1]).toBeGreaterThan(e[k]);
  });

  it('ohne Absenkung kommt das Signal exakt um DENOISE_LATENCY verzögert heraus', () => {
    const dsp = new DenoiseDsp(SR);
    dsp.set({ reduce: 0 });
    const n = BLOCK * 80;
    const inL = noise(n, 0.1);
    const inR = noise(n, 0.1);
    const l = inL.slice();
    const r = inR.slice();
    run(dsp, l, r);
    let dev = 0;
    for (let i = DENOISE_LATENCY; i < n; i++) {
      dev = Math.max(dev, Math.abs(l[i] - inL[i - DENOISE_LATENCY]), Math.abs(r[i] - inR[i - DENOISE_LATENCY]));
    }
    expect(dev).toBeLessThan(1e-6);
  });

  it('lernt das Rauschen aus einer Pause und senkt es danach um REDUCTION ab, die Stimme bleibt', () => {
    const dsp = new DenoiseDsp(SR);
    const params: Record<string, number> = { reduce: 20, thresh: 0, smooth: 50, mode: 1, listen: 0, learn: 1, prof: 0 };
    dsp.set(params);
    const pause = noise(SR, 0.003); // ~ -50 dBFS Rauschen
    run(dsp, pause);
    dsp.set({ ...params, learn: 0 });
    const learned = dsp.takeLearned()!;
    expect(learned).toHaveLength(DN_BANDS);
    expect(dsp.takeLearned()).toBeNull();
    // Pegel des gelernten Bilds passt grob zum Rauschen (Leistung je Sample, gefärbt)
    expect(Math.max(...learned)).toBeLessThan(-35);
    expect(Math.max(...learned)).toBeGreaterThan(-70);

    // Danach: 1 s nur Rauschen, dann 1 s Ton (Vokal-ähnlich: 220 Hz mit Obertönen) plus Rauschen
    const n = SR * 2;
    const nz = noise(n, 0.003);
    const voice = new Float32Array(n);
    for (let i = SR; i < n; i++) {
      const t = i / SR;
      voice[i] = 0.1 * Math.sin(2 * Math.PI * 220 * t) + 0.05 * Math.sin(2 * Math.PI * 440 * t) + 0.03 * Math.sin(2 * Math.PI * 660 * t);
    }
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = nz[i] + voice[i];
    const y = x.slice();
    run(dsp, y);
    const L = DENOISE_LATENCY;
    const noiseIn = rms(nz, SR / 4, SR - L);
    const noiseOut = rms(y, SR / 4 + L, SR);
    expect(db(noiseOut / noiseIn)).toBeLessThan(-15);
    expect(db(noiseOut / noiseIn)).toBeGreaterThan(-22);
    // Stimme: Ausgang ≈ Stimme (verzögert), Fehler deutlich unter dem Rauschen von vorher
    let err = 0;
    for (let i = SR + SR / 4; i < n; i++) err += (y[i] - voice[i - L]) ** 2;
    err = Math.sqrt(err / (n - SR - SR / 4));
    expect(db(rms(voice, SR + SR / 4, n) / err)).toBeGreaterThan(25);
  });

  it('übernimmt ein gespeichertes Rauschbild aus den Reglern', () => {
    const a = new DenoiseDsp(SR);
    a.set({ reduce: 20, mode: 1, learn: 1 });
    run(a, noise(SR / 2, 0.003));
    a.set({ reduce: 20, mode: 1, learn: 0 });
    const learned = a.takeLearned()!;
    const p: Record<string, number> = { reduce: 20, mode: 1, prof: 1 };
    learned.forEach((v, k) => (p[profileKey(k)] = v));
    const b = new DenoiseDsp(SR);
    b.set(p);
    seed = 99;
    const x1 = noise(SR, 0.003);
    seed = 99;
    const x2 = noise(SR, 0.003);
    a.reset();
    run(a, x1);
    run(b, x2);
    // Gleiches Rauschbild (gerundet auf 0,1 dB) → praktisch gleiches Ergebnis
    expect(Math.abs(db(rms(x1, SR / 2) / rms(x2, SR / 2)))).toBeLessThan(0.1);
  });

  it('AUTO findet stationäres Rauschen ohne LEARN', () => {
    const dsp = new DenoiseDsp(SR);
    dsp.set({ reduce: 20, mode: 0 });
    const x = noise(SR * 2, 0.003);
    const y = x.slice();
    run(dsp, y);
    expect(db(rms(y, SR) / rms(x, SR))).toBeLessThan(-12);
  });

  it('LISTEN NOISE gibt das Entfernte aus: Summe mit dem Ausgang ergibt das Original', () => {
    const p = { reduce: 20, mode: 0 };
    const a = new DenoiseDsp(SR);
    const b = new DenoiseDsp(SR);
    a.set(p);
    b.set({ ...p, listen: 1 });
    const x = noise(SR, 0.01);
    const ya = x.slice();
    const yb = x.slice();
    run(a, ya);
    run(b, yb);
    let dev = 0;
    for (let i = DENOISE_LATENCY; i < x.length; i++) dev = Math.max(dev, Math.abs(ya[i] + yb[i] - x[i - DENOISE_LATENCY]));
    expect(dev).toBeLessThan(1e-5);
  });

  it('Mono rechnet wie Stereo mit zwei gleichen Kanälen', () => {
    const a = new DenoiseDsp(SR);
    const b = new DenoiseDsp(SR);
    a.set({ reduce: 18, mode: 0 });
    b.set({ reduce: 18, mode: 0 });
    const x = noise(SR / 2, 0.01);
    const m = x.slice();
    const l = x.slice();
    const r = x.slice();
    run(a, m);
    run(b, l, r);
    let dev = 0;
    for (let i = 0; i < x.length; i++) dev = Math.max(dev, Math.abs(m[i] - l[i]), Math.abs(m[i] - r[i]));
    expect(dev).toBeLessThan(1e-6);
  });

  it('digitale Stille wird nicht als Rauschen gelernt', () => {
    const dsp = new DenoiseDsp(SR);
    dsp.set({ learn: 1 });
    run(dsp, new Float32Array(SR / 2));
    dsp.set({ learn: 0 });
    expect(dsp.takeLearned()).toBeNull();
  });
});
