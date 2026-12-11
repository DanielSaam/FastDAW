// Kosten rund um MIDI-Clips und Instrumente im Browser, wie auf einem schwachen Handy (CDP-CPU-
// Drosselung 6x):
//  - Vorhören einer Taste / eines Akkords in der Piano Roll: wie lange der Haupt-Thread blockiert
//  - erster Anschlag ohne vorbereiteten Live-Synth: Zeit bis der Worklet spielbereit ist
//  - Session laden: 8 KOLOSS-Clips (je 4 Takte Akkorde) bis alle gerechnet sind
//  - Regler ziehen: 20 Änderungen im 50-ms-Takt, Zeit vom Loslassen bis alle Clips neu klingen
//  - App.changed() bei 40 MIDI-Clips x 300 Noten (Haupt-Thread je Änderung)
//
//   npx vite --port 5173 &   node scripts/bench-midi.mjs [drossel=6]
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-tools/node_modules/playwright');
}
const { chromium } = playwright;

const rate = Number(process.argv[2] ?? 6);
const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await b.newPage({ viewport: { width: 891, height: 411 } });
await page.goto('http://localhost:5173/');
await page.waitForFunction(() => window.fastdaw && !window.fastdaw.loading);
const cdp = await page.context().newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate });

const r = await page.evaluate(async () => {
  const a = window.fastdaw;
  const out = {};
  const idle = async () => {
    while (a.midi.pending) await new Promise((res) => setTimeout(res, 5));
  };
  const t = a.addInstrumentTrack('RAUMSCHIFF');
  const chord = (bar) => [0, 4, 7, 11].map((s) => ({ p: 52 + s + (bar % 4) * 2, t: bar * 3840, d: 3840, v: 90 }));

  // Erster Anschlag, kalt: Worklet laden und Instrument aufbauen
  {
    const t0 = performance.now();
    await a.live.slot(t);
    out.coldSlotMs = performance.now() - t0;
  }
  // Vorhören: Haupt-Thread-Blockade je Aufruf (synchroner Teil)
  const tap = a.live.tap ? (p) => a.live.tap(t, p, 100, 0.35) : (p) => a.midi.preview(t, p, 100);
  for (const name of ['RAUMSCHIFF', 'STRAHL']) {
    t.instrument.koloss = (await import('/src/midi/koloss/presets.ts')).kolossPreset(name);
    let worst = 0, sum = 0;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      tap(60 + i);
      const ms = performance.now() - t0;
      worst = Math.max(worst, ms);
      sum += ms;
      await new Promise((res) => setTimeout(res, 50));
    }
    const t0 = performance.now();
    for (const p of [60, 64, 67, 71, 74, 77]) tap(p);
    out[`tap ${name} mean ms`] = sum / 5;
    out[`tap ${name} worst ms`] = worst;
    out[`chord6 ${name} ms`] = performance.now() - t0;
  }
  t.instrument.koloss = (await import('/src/midi/koloss/presets.ts')).kolossPreset('STRAHL');

  // Session: 8 Clips mit je 4 Takten Akkorden
  const bar = (60 / a.project.bpm) * a.project.beatsPerBar;
  t.clips.length = 0;
  for (let i = 0; i < 8; i++) {
    const notes = [];
    for (let k = 0; k < 4; k++) notes.push(...chord(k));
    a.createMidiClip(t.id, i * 4 * bar, 4, { notes });
  }
  {
    const t0 = performance.now();
    a.changed(true);
    await idle();
    out.load8ClipsMs = performance.now() - t0;
  }
  // Regler ziehen: Hüllkurve Release in 20 Schritten
  {
    for (let i = 0; i < 20; i++) {
      t.instrument.koloss.env1.r = 0.2 + i * 0.02;
      a.changed();
      await new Promise((res) => setTimeout(res, 50));
    }
    const t0 = performance.now();
    await idle();
    out.knobSettleMs = performance.now() - t0;
  }
  // changed() mit vielen Noten (Clips schon gerechnet: nur der Abgleich)
  {
    const t2 = a.addInstrumentTrack('PLUCK');
    t2.mute = true;
    for (let i = 0; i < 40; i++) {
      const notes = Array.from({ length: 300 }, (_, k) => ({ p: 48 + (k % 24), t: k * 120, d: 100, v: 100 }));
      a.createMidiClip(t2.id, 40 * bar + i * 10 * bar, 10, { notes });
    }
    a.changed(true);
    await idle();
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) a.midi.sync(a.project);
    out.syncMs = (performance.now() - t0) / 10;
  }
  return out;
});
for (const [k, v] of Object.entries(r)) console.log(`${k.padEnd(26)} ${v.toFixed(1)}`);
console.log(`(Drossel ${rate}x, hardwareConcurrency ${await page.evaluate(() => navigator.hardwareConcurrency)})`);
await b.close();
