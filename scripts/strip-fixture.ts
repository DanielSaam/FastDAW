// Referenz für den Rust-Kanalzug: rechnet ein Testsignal durch die Web-Version (ChannelStripDsp)
// und schreibt Einstellungen, Eingang und Ausgang nach src-tauri/tests/fixtures/strip.json.
// Der Rust-Test (strip::tests::matches_web_version) vergleicht damit.
//
//   npx esbuild scripts/strip-fixture.ts --bundle --platform=node --format=esm --outfile=/tmp/strip-fixture.mjs
//   node /tmp/strip-fixture.mjs   (im Repo-Hauptordner)
import { writeFileSync } from 'node:fs';
import { createComp } from '../src/comp';
import { convertEq, createEq } from '../src/eq';
import { ChannelStripDsp } from '../src/audio/stripdsp';
import { nativeStrip } from '../src/audio/native/strip';

const SR = 48000;
const BLOCK = 128;
const BLOCKS = 100;
const n = BLOCK * BLOCKS;

// Testsignal: tiefer Ton, Höhen, Rauschen (LCG), lauter werdend, damit der Kompressor arbeitet
let seed = 12345;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
const inL = new Float32Array(n);
const inR = new Float32Array(n);
for (let i = 0; i < n; i++) {
  const t = i / SR;
  const env = 0.2 + (0.8 * i) / n;
  inL[i] = env * (0.5 * Math.sin(2 * Math.PI * 110 * t) + 0.3 * Math.sin(2 * Math.PI * 3000 * t) + 0.2 * noise());
  inR[i] = env * (0.4 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 7000 * t) + 0.2 * noise());
}

const eq = createEq('brit');
eq.hpf = 80;
eq.bands[0].gain = 6;
eq.bands[1].gain = -4;
eq.bands[2].gain = 5;
eq.bands[3].gain = 3;
const comp = { ...createComp(), on: true, threshold: -24, ratio: 4, attack: 2, release: 150 };

/** Float32 als Base64 (little endian), hält die Datei klein */
const b64 = (a: Float32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

type Change = { block: number; apply: () => void };
let cur = { eq, comp };
const changes: Change[] = [
  { block: 0, apply: () => {} },
  { block: 15, apply: () => (cur.eq.bands[1].gain = 8) },
  { block: 30, apply: () => (cur.eq.on = false) },
  { block: 40, apply: () => ((cur.eq.on = true), (cur.comp.preEq = true)) },
  { block: 55, apply: () => (cur.comp.on = false) },
  { block: 65, apply: () => (cur.eq = { ...convertEq(cur.eq, 'nash'), lpf: 9000 }) },
  { block: 80, apply: () => ((cur.comp.on = true), (cur.comp.ratio = 8), (cur.comp.makeup = 3)) },
];

const run = (stereo: boolean) => {
  cur = { eq: structuredClone(eq), comp: { ...comp } };
  const dsp = new ChannelStripDsp(SR);
  const l = inL.slice();
  const r = stereo ? inR.slice() : l;
  const settings: { block: number; strip: ReturnType<typeof nativeStrip> }[] = [];
  const gr: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const c = changes.find((x) => x.block === b);
    if (c) {
      c.apply();
      dsp.set({ eq: structuredClone(cur.eq), comp: { ...cur.comp } });
      settings.push({ block: b, strip: nativeStrip(cur.eq, cur.comp) });
    }
    const o = b * BLOCK;
    const lb = l.subarray(o, o + BLOCK);
    // Mono: derselbe Puffer für beide Seiten (r === l), wie im Worklet
    gr.push(dsp.process(lb, stereo ? r.subarray(o, o + BLOCK) : lb, BLOCK));
  }
  return { settings, outL: b64(l), outR: stereo ? b64(r) : null, gr };
};

const out = { sampleRate: SR, block: BLOCK, inL: b64(inL), inR: b64(inR), stereo: run(true), mono: run(false) };
writeFileSync('src-tauri/tests/fixtures/strip.json', JSON.stringify(out));
console.log('strip.json geschrieben');
