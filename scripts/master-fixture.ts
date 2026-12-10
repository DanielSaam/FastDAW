// Referenz für Bus-Kompressor und Limiter der Rust-Engine (src-tauri/src/audio/master.rs): rechnet
// ein Testsignal durch die Web-Version (src/audio/masterdsp.ts) und schreibt Einstellungen,
// Eingang, Ausgang und Pegelreduktion nach src-tauri/tests/fixtures/master.json. Ablauf wie im
// Worklet (dsp-worklet.ts): set, reset, dann Blöcke zu 128. Der Rust-Test
// (master::tests::matches_web_version) erwartet bitgleiche Ergebnisse.
//
//   npx esbuild scripts/master-fixture.ts --bundle --platform=node --format=esm --outfile=/tmp/master-fixture.mjs
//   node /tmp/master-fixture.mjs   (im Repo-Hauptordner)
import { writeFileSync } from 'node:fs';
import { BusCompDsp, LimiterDsp } from '../src/audio/masterdsp';

const SR = 48000;
const BLOCK = 128;
const BLOCKS = 150;
const n = BLOCK * BLOCKS;

let seed = 99;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
const inL = new Float32Array(n);
const inR = new Float32Array(n);
for (let i = 0; i < n; i++) {
  const t = i / SR;
  // Laut werdend mit Spitzen über 0 dBFS (Limiter) und einer leisen Stelle (Release)
  const quiet = Math.floor(i / (BLOCK * 25)) % 3 === 1 ? 0.05 : 1;
  const env = quiet * (0.2 + (1.4 * i) / n);
  inL[i] = env * (0.6 * Math.sin(2 * Math.PI * 90 * t) + 0.3 * Math.sin(2 * Math.PI * 3300 * t) + 0.15 * noise());
  inR[i] = env * (0.5 * Math.sin(2 * Math.PI * 140 * t) + 0.3 * Math.sin(2 * Math.PI * 9000 * t) + 0.15 * noise());
}

const b64 = (a: Float32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

type P = Record<string, number>;
interface Dsp {
  set(p: P): void;
  reset(): void;
  process(l: Float32Array, r: Float32Array, n: number): number;
}

const comp = (p: P) => ({ threshold: -18, ratio: 4, attack: 10, release: 0, makeup: 0, ...p });
const lim = (p: P) => ({ gain: 0, ceiling: -0.3, ...p });
const cases: { type: string; make: () => Dsp; changes: { block: number; params: P }[] }[] = [
  { type: 'comp', make: () => new BusCompDsp(SR) as unknown as Dsp, changes: [{ block: 0, params: comp({}) }, { block: 60, params: comp({ ratio: 10, attack: 0.3, makeup: 4 }) }] },
  { type: 'comp', make: () => new BusCompDsp(SR) as unknown as Dsp, changes: [{ block: 0, params: comp({ release: 0.3, threshold: -25, ratio: 2 }) }, { block: 90, params: comp({ release: 1.2, threshold: -8 }) }] },
  { type: 'limiter', make: () => new LimiterDsp(SR) as unknown as Dsp, changes: [{ block: 0, params: lim({}) }, { block: 70, params: lim({ gain: 6, ceiling: -1 }) }] },
  { type: 'limiter', make: () => new LimiterDsp(SR) as unknown as Dsp, changes: [{ block: 0, params: lim({ gain: 12, ceiling: -3 }) }] },
];

const out = cases.map((c) => {
  const dsp = c.make();
  dsp.set(c.changes[0].params);
  dsp.reset();
  const l = Float32Array.from(inL);
  const r = Float32Array.from(inR);
  const gr: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const ch = c.changes.find((x) => x.block === b && b > 0);
    if (ch) dsp.set(ch.params);
    gr.push(dsp.process(l.subarray(b * BLOCK, (b + 1) * BLOCK), r.subarray(b * BLOCK, (b + 1) * BLOCK), BLOCK));
  }
  return { type: c.type, settings: c.changes, outL: b64(l), outR: b64(r), gr };
});

writeFileSync('src-tauri/tests/fixtures/master.json', JSON.stringify({ sampleRate: SR, block: BLOCK, inL: b64(inL), inR: b64(inR), cases: out }));
console.log('master.json geschrieben');
