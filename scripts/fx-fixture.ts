// Referenz für die Rust-Dynamikmodule des FX-Racks: rechnet ein Testsignal durch die Web-Version
// (OPTO, FET, DE-ESSER, GATE aus src/audio/fxdsp.ts, PITCH TUNE aus tunedsp.ts, DENOISER aus denoisedsp.ts) und schreibt Einstellungen, Eingang und
// Ausgang nach src-tauri/tests/fixtures/fx.json. Der Rust-Test (fxdsp::tests::matches_web_version)
// vergleicht damit. Ablauf wie im Worklet (dsp-worklet.ts): set, reset, dann Blöcke zu 128.
//
//   npx esbuild scripts/fx-fixture.ts --bundle --platform=node --format=esm --outfile=/tmp/fx-fixture.mjs
//   node /tmp/fx-fixture.mjs   (im Repo-Hauptordner)
import { writeFileSync } from 'node:fs';
import { DeEsserDsp, FetDsp, GateDsp, OptoDsp } from '../src/audio/fxdsp';
import { PitchTuneDsp } from '../src/audio/tunedsp';
import { DenoiseDsp } from '../src/audio/denoisedsp';
import { defaultParams, fxDef } from '../src/fx/registry';

const SR = 48000;
const BLOCK = 128;
const BLOCKS = 120;
const n = BLOCK * BLOCKS;

// Testsignal: Ton, Zischlaute (7 kHz), Rauschen; lauter werdend, mit leisen Lücken fürs Gate
let seed = 4242;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
const inL = new Float32Array(n);
const inR = new Float32Array(n);
for (let i = 0; i < n; i++) {
  const t = i / SR;
  const gap = Math.floor(i / (BLOCK * 12)) % 3 === 2 ? 0.003 : 1;
  const env = gap * (0.15 + (0.85 * i) / n);
  inL[i] = env * (0.5 * Math.sin(2 * Math.PI * 150 * t) + 0.3 * Math.sin(2 * Math.PI * 7000 * t) + 0.2 * noise());
  inR[i] = env * (0.4 * Math.sin(2 * Math.PI * 233 * t) + 0.25 * Math.sin(2 * Math.PI * 8500 * t) + 0.2 * noise());
}

const b64 = (a: Float32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

type P = Record<string, number>;
interface Dsp {
  set(p: P): void;
  reset(): void;
  process(l: Float32Array, r: Float32Array, n: number): number;
}

// Gespeichertes Rauschbild für den DENOISER (leicht abfallend nach oben, wie Mikrofonrauschen)
const profile: P = { prof: 1 };
for (let k = 0; k < 48; k++) profile[`n${k}`] = Math.round((-52 - k * 0.3 + (k % 5) * 0.7) * 10) / 10;

const cases: { type: string; make: () => Dsp; changes: { block: number; params: P }[] }[] = [
  {
    type: 'opto',
    make: () => new OptoDsp(SR),
    changes: [
      { block: 0, params: { peak: 60, gain: 4 } },
      { block: 50, params: { peak: 80, gain: 8, mode: 1 } },
      { block: 90, params: { peak: 20, gain: -3, mode: 0 } },
    ],
  },
  {
    type: 'fet',
    make: () => new FetDsp(SR),
    changes: [
      { block: 0, params: { input: 12, output: -4, attack: 5, release: 6 } },
      { block: 40, params: { input: 18, output: -8, ratio: 4, mix: 60 } },
      { block: 80, params: { input: 6, output: 0, ratio: 2, attack: 1.5, release: 2 } },
    ],
  },
  {
    type: 'deesser',
    make: () => new DeEsserDsp(SR),
    changes: [
      { block: 0, params: { freq: 5000, thresh: -30, range: 10 } },
      { block: 40, params: { mode: 1, thresh: -35 } },
      { block: 70, params: { listen: 1, freq: 8000 } },
      { block: 95, params: { listen: 0, mode: 0, range: 4 } },
    ],
  },
  {
    type: 'gate',
    make: () => new GateDsp(SR),
    changes: [
      { block: 0, params: { thresh: -30, range: 60, hold: 20, release: 80 } },
      { block: 45, params: { key: 400, attack: 5, range: 80 } },
      { block: 85, params: { thresh: -50, hold: 200, release: 500 } },
    ],
  },
  {
    type: 'denoise',
    make: () => new DenoiseDsp(SR),
    changes: [
      { block: 0, params: { reduce: 18, smooth: 30, mode: 0 } },
      // Lernen über eine Lücke, danach mit dem gelernten Bild (Regler noch ohne Bild)
      { block: 24, params: { learn: 1 } },
      { block: 36, params: { learn: 0, mode: 1, thresh: 3 } },
      { block: 60, params: { listen: 1, smooth: 80 } },
      // Gespeichertes Bild aus den Reglern
      { block: 80, params: { listen: 0, reduce: 30, ...profile } },
      { block: 100, params: { mode: 0, thresh: -4 } },
    ],
  },
  {
    type: 'tune',
    make: () => new PitchTuneDsp(SR),
    changes: [
      { block: 0, params: { speed: 0, key: 2, scale: 1 } },
      { block: 50, params: { speed: 80 } },
      { block: 90, params: { speed: 300, key: 9, scale: 2 } },
    ],
  },
];

const run = (c: (typeof cases)[number], stereo: boolean) => {
  let params: P = defaultParams(fxDef(c.type)!);
  const dsp = c.make();
  const l = inL.slice();
  const r = stereo ? inR.slice() : l;
  const settings: { block: number; params: P }[] = [];
  const gr: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const ch = c.changes.find((x) => x.block === b);
    if (ch) {
      params = { ...params, ...ch.params };
      dsp.set(params);
      if (b === 0) dsp.reset();
      settings.push({ block: b, params });
    }
    const o = b * BLOCK;
    const lb = l.subarray(o, o + BLOCK);
    gr.push(dsp.process(lb, stereo ? r.subarray(o, o + BLOCK) : lb, BLOCK));
  }
  return { settings, outL: b64(l), outR: stereo ? b64(r) : null, gr };
};

const out = {
  sampleRate: SR,
  block: BLOCK,
  inL: b64(inL),
  inR: b64(inR),
  cases: cases.map((c) => ({ type: c.type, stereo: run(c, true), mono: run(c, false) })),
};
writeFileSync('src-tauri/tests/fixtures/fx.json', JSON.stringify(out));
console.log('fx.json geschrieben');
