// Referenz für TUBE, TAPE und PROGRAM EQ der Rust-Engine: Diese Module sind im Browser
// Web-Audio-Knoten (WaveShaper mit 4x Oversampling, Biquads), also rechnet Chromium die Referenz.
// Läuft mit Playwright (vorinstalliertes Chromium):
//
//   npx esbuild scripts/color-fixture.ts --bundle --format=iife --outfile=/tmp/color-fixture.js
//   node scripts/color-fixture-run.mjs   (im Repo-Hauptordner, schreibt src-tauri/tests/fixtures/color.json)
//
// Der Rust-Test (color::tests::close_to_chrome) vergleicht mit Toleranz: Das Oversampling-Filter
// ist ein eigenes, darum nicht bitgleich.
import { TUBE } from '../src/fx/tube';
import { TAPE } from '../src/fx/tape';
import { PROGEQ } from '../src/fx/progeq';
import { defaultParams } from '../src/fx/registry';
import type { FxDef } from '../src/fx/types';

const SR = 48000;
const N = SR / 2;

const b64 = (a: Float32Array) => {
  const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
};

function signal(): [Float32Array, Float32Array] {
  let seed = 777;
  const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  const l = new Float32Array(N);
  const r = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const env = 0.1 + (0.8 * i) / N;
    l[i] = env * (0.6 * Math.sin(2 * Math.PI * 110 * t) + 0.25 * Math.sin(2 * Math.PI * 2500 * t) + 0.1 * noise());
    r[i] = env * (0.5 * Math.sin(2 * Math.PI * 180 * t) + 0.2 * Math.sin(2 * Math.PI * 6000 * t) + 0.1 * noise());
  }
  return [l, r];
}

async function render(def: FxDef, params: Record<string, number>, inL: Float32Array, inR: Float32Array) {
  const ctx = new OfflineAudioContext(2, N, SR);
  const buf = ctx.createBuffer(2, N, SR);
  buf.copyToChannel(inL, 0);
  buf.copyToChannel(inR, 1);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const p = def.create(ctx);
  p.apply(params, false);
  src.connect(p.input);
  p.output.connect(ctx.destination);
  src.start();
  const out = await ctx.startRendering();
  return [out.getChannelData(0), out.getChannelData(1)];
}

const CASES: [FxDef, Record<string, number>][] = [
  [TUBE, {}],
  [TUBE, { drive: 24, tone: 5000, mix: 60, output: -3 }],
  [TAPE, {}],
  [TAPE, { drive: 18, speed: 0, output: 2 }],
  [PROGEQ, { lowBoost: 6, lowAtten: 4, highBoost: 5, highAtten: 3, bandwidth: 2, lowFreq: 1, highFreq: 3, attenSel: 0 }],
];

(window as unknown as { fixture: () => Promise<unknown> }).fixture = async () => {
  const [inL, inR] = signal();
  const cases = [];
  for (const [def, p] of CASES) {
    const params = { ...defaultParams(def), ...p };
    const [l, r] = await render(def, params, inL, inR);
    cases.push({ type: def.type, params, outL: b64(l), outR: b64(r) });
  }
  return { sampleRate: SR, inL: b64(inL), inR: b64(inR), cases };
};
