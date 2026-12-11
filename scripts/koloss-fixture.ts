// Referenz für die Rust-Version des KOLOSS (src-tauri/src/audio/koloss): rechnet alle Werks-Presets
// und einige Sonderfälle (Stimmenklau, Mono-Gleiten, Arp-Arten, FM/Ring, Filterarten, LFO-Formen)
// mit renderKoloss aus src/midi/koloss/engine.ts und schreibt Einstellungen, Noten, Länge, Pegel und
// jedes n-te Sample nach src-tauri/tests/fixtures/koloss.json. Der Rust-Test
// (koloss::tests::matches_web_version) vergleicht damit.
//
//   npx esbuild scripts/koloss-fixture.ts --bundle --platform=node --format=esm --outfile=/tmp/koloss-fixture.mjs
//   node /tmp/koloss-fixture.mjs   (im Repo-Hauptordner)
import { writeFileSync } from 'node:fs';
import type { Note } from '../src/midi/notes';
import { renderKoloss } from '../src/midi/koloss/engine';
import { type KolossParams, normalizeKoloss } from '../src/midi/koloss/params';
import { KOLOSS_PRESETS, kolossPreset } from '../src/midi/koloss/presets';

const SR = 48000;
const BPM = 128;
const POINTS = 800;

const SEQ: Note[] = [
  { p: 60, t: 0, d: 1920, v: 100 },
  { p: 64, t: 0, d: 1920, v: 80 },
  { p: 67, t: 240, d: 1680, v: 110 },
  { p: 72, t: 960, d: 960, v: 90 },
  { p: 74, t: 1440, d: 240, v: 100, s: 1 },
  { p: 48, t: 2400, d: 480, v: 127 },
  { p: 55, t: 2640, d: 600, v: 60 },
  { p: 62, t: 2880, d: 200, v: 100 },
  { p: 99, t: 3000, d: 100, v: 100, m: 1 },
];

const clone = (p: KolossParams): KolossParams => JSON.parse(JSON.stringify(p));
const cases: { name: string; p: KolossParams; notes: Note[] }[] = KOLOSS_PRESETS.map((x) => ({ name: x.name, p: kolossPreset(x.name), notes: SEQ }));

const base = () => clone(kolossPreset('STRAHL'));
{
  const p = base();
  p.poly = 2;
  cases.push({ name: 'steal', p, notes: SEQ });
}
{
  const p = base();
  p.mono = true;
  p.glide = 0.08;
  const legato: Note[] = [
    { p: 48, t: 0, d: 900, v: 100 },
    { p: 55, t: 480, d: 900, v: 100 },
    { p: 51, t: 1200, d: 300, v: 100 },
    { p: 60, t: 2400, d: 480, v: 70 },
  ];
  cases.push({ name: 'mono-glide', p, notes: legato });
}
for (const mode of ['up', 'down', 'updown', 'random', 'order', 'chord'] as const) {
  const p = base();
  p.arp = { on: true, mode, rate: 13, oct: 2, gate: 0.6, swing: 0.2 };
  cases.push({ name: `arp-${mode}`, p, notes: SEQ });
}
for (const fmMode of ['fm', 'ring'] as const) {
  const p = base();
  p.a.on = p.b.on = true;
  p.fmMode = fmMode;
  p.fm = 0.6;
  p.b.uni = 3;
  cases.push({ name: `fm-${fmMode}`, p, notes: SEQ });
}
for (const type of ['lp24', 'lp12', 'hp12', 'bp', 'notch', 'dirty'] as const) {
  const p = base();
  p.f1 = { ...p.f1, on: true, type, cutoff: 900, reso: 0.7, drive: 0.3, env: 2, key: 0.5 };
  p.f2 = { ...p.f2, on: true, type: 'lp12', cutoff: 4000, reso: 0.2 };
  p.serial = type !== 'bp';
  p.balance = 0.4;
  cases.push({ name: `filter-${type}`, p, notes: SEQ });
}
for (const shape of ['sine', 'tri', 'saw', 'ramp', 'square', 'sh', 'smooth'] as const) {
  const p = base();
  p.lfo1 = { shape, rate: 5.3, sync: 0, retrig: false, fade: 0.2 };
  p.lfo2 = { shape: 'tri', rate: 1, sync: 10, retrig: true, fade: 0 };
  p.mods[0] = { src: 'lfo1', dst: 'f1Cut', amt: 0.4 };
  p.mods[1] = { src: 'lfo2', dst: 'lfo1Rate', amt: 0.5 };
  p.mods[2] = { src: 'lfo1', dst: 'pan', amt: 0.5 };
  p.mods[3] = { src: 'rand', dst: 'aPos', amt: 0.3 };
  p.sub = { on: true, shape: 'square', oct: -1, level: 0.5 };
  p.noise = { on: true, color: 0.4, level: 0.3 };
  cases.push({ name: `lfo-${shape}`, p, notes: SEQ });
}

const out = cases.map(({ name, p: raw, notes }) => {
  const p = normalizeKoloss(raw);
  const [l, r] = renderKoloss(notes, p, BPM, SR);
  const stride = Math.max(1, Math.ceil(l.length / POINTS));
  const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / Math.max(1, x.length));
  const pick = (x: Float32Array) => Array.from({ length: Math.ceil(x.length / stride) }, (_, i) => x[i * stride]);
  return { name, params: p, notes, len: l.length, rms: [rms(l), rms(r)], stride, l: pick(l), r: pick(r) };
});
writeFileSync('src-tauri/tests/fixtures/koloss.json', JSON.stringify({ sr: SR, bpm: BPM, cases: out }));
console.log(`${out.length} Fälle`, out.map((c) => `${c.name}:${(c.len / SR).toFixed(1)}s`).join(' '));
