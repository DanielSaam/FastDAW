// Referenz für CHORUS ENSEMBLE, TAPE ECHO und PLATE · SPRING der Rust-Engine (src-tauri/src/audio/
// space.rs): Im Browser sind es Web-Audio-Knoten (DelayNode, OscillatorNode, ConvolverNode …),
// also rechnet Chromium die Referenz. Im OfflineAudioContext starten die LFOs bei Zeit 0 mit
// Phase 0, darum lässt sich auch mit Modulation vergleichen. Läuft mit Playwright:
//
//   npx esbuild scripts/space-fixture.ts --bundle --format=iife --outfile=/tmp/space-fixture.js
//   node scripts/space-fixture-run.mjs   (im Repo-Hauptordner, schreibt src-tauri/tests/fixtures/space.json)
//
// Der Rust-Test (space::tests::close_to_chrome) vergleicht mit Toleranz.
import { CHORUS } from '../src/fx/chorus';
import { ECHO } from '../src/fx/echo';
import { REVERB } from '../src/fx/reverb';
import { generateIr } from '../src/fx/reverbir';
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

/** Kurze Töne mit Pausen dazwischen, damit Echo und Hall ausklingen */
function signal(): [Float32Array, Float32Array] {
  let seed = 4711;
  const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  const l = new Float32Array(N);
  const r = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const gate = t % 0.15 < 0.05 ? 1 : 0;
    l[i] = gate * (0.5 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 3100 * t) + 0.1 * noise());
    r[i] = gate * (0.4 * Math.sin(2 * Math.PI * 330 * t) + 0.2 * Math.sin(2 * Math.PI * 5200 * t) + 0.1 * noise());
  }
  return [l, r];
}

async function render(def: FxDef, params: Record<string, number>, inL: Float32Array, inR: Float32Array, mono: boolean, bpm: number) {
  const ctx = new OfflineAudioContext(2, N, SR);
  const buf = ctx.createBuffer(mono ? 1 : 2, N, SR);
  buf.copyToChannel(inL, 0);
  if (!mono) buf.copyToChannel(inR, 1);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const p = def.create(ctx);
  p.setTempo?.(bpm);
  p.apply(params, false);
  src.connect(p.input);
  p.output.connect(ctx.destination);
  src.start();
  const out = await ctx.startRendering();
  return [out.getChannelData(0), out.getChannelData(1)];
}

const CASES: [FxDef, Record<string, number>, boolean?, number?][] = [
  [CHORUS, {}],
  [CHORUS, { mode: 1, rate: 1.3, depth: 80, age: 10, mix: 70 }],
  [CHORUS, { mode: 2, rate: 0.4, depth: 60, age: 90, mix: 50 }, true],
  [ECHO, { time: 60, feedback: 70, wow: 0, tone: 5000 }],
  [ECHO, { time: 45, feedback: 105, wow: 60, mix: 40 }, true],
  [ECHO, { sync: 4, feedback: 50 }, false, 140],
  [REVERB, { decay: 0.5, predelay: 10 }],
  [REVERB, { decay: 0.6, type: 1, mix: 50, lowcut: 300, tone: 5000 }, true],
  [REVERB, { decay: 0.45, type: 2, predelay: 0 }],
];

(window as unknown as { fixture: () => Promise<unknown> }).fixture = async () => {
  const [inL, inR] = signal();
  const cases = [];
  for (const [def, p, mono = false, bpm = 120] of CASES) {
    const params = { ...defaultParams(def), ...p };
    const [l, r] = await render(def, params, inL, inR, mono, bpm);
    cases.push({ type: def.type, params: def.type === 'echo' ? { ...params, bpm } : params, mono, outL: b64(l), outR: b64(r) });
  }
  // Impulsantworten (unnormiert) zum direkten Vergleich mit generate_ir
  const irs = [0, 1, 2].map((type) => {
    const [l, r] = generateIr(type, 0.5, SR);
    return { type, decay: 0.5, l: b64(l), r: b64(r) };
  });
  return { sampleRate: SR, inL: b64(inL), inR: b64(inR), cases, irs };
};
