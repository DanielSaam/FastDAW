// Referenz für die Mastering-DSP der Rust-Engine (src-tauri/src/audio/mastering.rs und der
// Bus-Kompressor mit MIX/SC HPF in master.rs): rechnet ein Testsignal durch die Web-Version
// (src/audio/masteringdsp.ts, masterdsp.ts) und schreibt Einstellungen, Ausgang und Messblöcke
// nach src-tauri/tests/fixtures/mastering.json. Ablauf wie im Worklet: set, reset, Blöcke zu 128.
// Der Rust-Test (mastering::tests::matches_web_version) erwartet bitgleiche Ergebnisse.
//
//   npx esbuild scripts/mastering-fixture.ts --bundle --platform=node --format=esm --outfile=/tmp/mastering-fixture.mjs
//   node /tmp/mastering-fixture.mjs   (im Repo-Hauptordner)
import { writeFileSync } from 'node:fs';
import { LoudnessDsp, MasterEqDsp, StereoDsp } from '../src/audio/masteringdsp';
import { BusCompDsp } from '../src/audio/masterdsp';
import { createMaster } from '../src/master';

const SR = 48000;
const BLOCK = 128;
const BLOCKS = 400;
const n = BLOCK * BLOCKS;

let seed = 7;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
const inL = new Float32Array(n);
const inR = new Float32Array(n);
for (let i = 0; i < n; i++) {
  const t = i / SR;
  const env = 0.3 + (0.9 * i) / n;
  inL[i] = env * (0.5 * Math.sin(2 * Math.PI * 45 * t) + 0.3 * Math.sin(2 * Math.PI * 2500 * t) + 0.15 * noise());
  inR[i] = env * (0.4 * Math.sin(2 * Math.PI * 70 * t + 1) + 0.3 * Math.sin(2 * Math.PI * 9000 * t) + 0.15 * noise());
}

const b64 = (a: Float32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

interface Dsp {
  set(p: unknown): void;
  reset(): void;
  process(l: Float32Array, r: Float32Array, n: number): number;
}

const eqp = (f: (m: ReturnType<typeof createMaster>) => void) => {
  const m = createMaster();
  f(m);
  return { input: m.input, eq: m.eq };
};

const cases: { type: string; make: () => Dsp; changes: { block: number; params: unknown }[] }[] = [
  {
    type: 'eq',
    make: () => new MasterEqDsp(SR) as unknown as Dsp,
    changes: [
      { block: 0, params: eqp((m) => ((m.input.trim = -3), (m.eq.on = true), (m.eq.hpf = 30), (m.eq.bands[0] = { gain: 2, freq: 80, ch: 'ms' }), (m.eq.bands[3] = { gain: 3, freq: 10000, ch: 's' }))) },
      { block: 80, params: eqp((m) => ((m.input.phaseL = true), (m.eq.on = true), (m.eq.bands[1] = { gain: -4, freq: 400, ch: 'm' }), (m.eq.bands[2] = { gain: 2.5, freq: 3000, ch: 'ms' }))) },
      { block: 200, params: eqp((m) => ((m.input.trim = 2), (m.eq.on = false))) },
      { block: 300, params: eqp((m) => ((m.eq.on = true), (m.eq.hpf = 60), (m.eq.bands[2] = { gain: -1.5, freq: 5000, ch: 's' }))) },
    ],
  },
  {
    type: 'stereo',
    make: () => new StereoDsp(SR) as unknown as Dsp,
    changes: [
      { block: 0, params: { amount: 140, bassMono: 0 } },
      { block: 100, params: { amount: 60, bassMono: 120 } },
      { block: 250, params: { amount: 200, bassMono: 300 } },
    ],
  },
  {
    type: 'comp',
    make: () => new BusCompDsp(SR) as unknown as Dsp,
    changes: [
      { block: 0, params: { on: true, threshold: -20, ratio: 4, attack: 3, release: 0, makeup: 2, mix: 60, scHpf: true } },
      { block: 150, params: { on: true, threshold: -14, ratio: 10, attack: 0.3, release: 0.3, makeup: 0, mix: 100, scHpf: false } },
      { block: 260, params: { on: true, threshold: -25, ratio: 2, attack: 30, release: 0, makeup: 4, mix: 30, scHpf: true } },
    ],
  },
  {
    type: 'loudness',
    make: () => new LoudnessDsp(SR) as unknown as Dsp,
    changes: [{ block: 0, params: {} }],
  },
];

const out = cases.map((c) => {
  const dsp = c.make();
  dsp.set(c.changes[0].params);
  dsp.reset();
  const l = Float32Array.from(inL);
  const r = Float32Array.from(inR);
  for (let b = 0; b < BLOCKS; b++) {
    const ch = c.changes.find((x) => x.block === b && b > 0);
    if (ch) dsp.set(ch.params);
    dsp.process(l.subarray(b * BLOCK, (b + 1) * BLOCK), r.subarray(b * BLOCK, (b + 1) * BLOCK), BLOCK);
  }
  const blocks = c.type === 'loudness' ? (dsp as unknown as LoudnessDsp).take() : [];
  return { type: c.type, settings: c.changes, outL: b64(l), outR: b64(r), blocks };
});

writeFileSync('src-tauri/tests/fixtures/mastering.json', JSON.stringify({ sampleRate: SR, block: BLOCK, inL: b64(inL), inR: b64(inR), cases: out }));
console.log('mastering.json geschrieben');
