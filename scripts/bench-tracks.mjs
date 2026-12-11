// Performance-Messung für viele Spuren mit EQ und Kompressor.
//
// Aufruf (Dev-Server muss laufen: npx vite --port 5173):
//   node scripts/bench-tracks.mjs [url] [throttle]
//
// Misst zwei Dinge:
//  1. Audio: rendert die Kanalzüge offline (gleicher Kanalzug-Worklet wie live) und setzt die
//     Rechenzeit ins Verhältnis zur Audiodauer. 25 % heißt: ein CPU-Kern ist zu einem Viertel
//     mit dem Audiothread beschäftigt. Ab etwa 60–70 % drohen auf dem Handy Aussetzer.
//  2. Oberfläche: Bildrate im Mixer und im Edit-Fenster während der Wiedergabe, mit per
//     CDP gedrosselter CPU (Standard 6x, entspricht grob einem schwächeren Android-Handy).
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-tools/node_modules/playwright');
}

const url = process.argv[2] ?? 'http://localhost:5173/';
const throttle = Number(process.argv[3] ?? 6);
const COUNTS = (process.env.COUNTS ?? "8,16,24,32").split(",").map(Number);
const browser = await playwright.chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 780, height: 360 }, hasTouch: true });
await page.goto(url);
await page.waitForFunction(() => 'fastdaw' in window);

/** Baut eine Session mit n Spuren, je ein 60-s-Clip, EQ mit Hochpass + 3 Bändern, Kompressor an. */
async function setup(n, dsp) {
  await page.evaluate(
    async ({ n, dsp }) => {
      const app = window.fastdaw;
      const model = await import('/src/model.ts');
      if (app.engine.playing) app.engine.stop();
      const sr = app.engine.ctx.sampleRate;
      const p = model.createProject();
      p.tracks = [];
      for (let i = 0; i < n; i++) {
        const t = model.createTrack(i);
        const id = 'bench' + i;
        if (!app.engine.buffers.has(id)) {
          const buf = new AudioBuffer({ length: sr * 60, sampleRate: sr, numberOfChannels: 1 });
          const d = buf.getChannelData(0);
          let seed = i + 1;
          for (let k = 0; k < d.length; k++) {
            seed = (seed * 16807) % 2147483647;
            d[k] = 0.3 * Math.sin((k * 2 * Math.PI * (110 + i * 20)) / sr) + 0.1 * (seed / 2147483647 - 0.5);
          }
          app.engine.buffers.set(id, buf);
        }
        t.clips = [{ id: 'c' + i, bufferId: id, name: 'Bench ' + (i + 1), start: 0, offset: 0, duration: 60 }];
        if (dsp) {
          t.eq.hpf = 80;
          t.eq.bands.forEach((b, j) => (b.gain = j % 2 ? -3 : 4));
          t.comp.on = true;
          t.comp.threshold = -20;
        }
        p.tracks.push(t);
      }
      app.project = p;
      app.changed(true);
    },
    { n, dsp },
  );
}

/** Offline-Rendering: Rechenzeit / Audiodauer in Prozent (Median aus 3 Läufen). */
async function audioLoad() {
  return page.evaluate(async () => {
    const app = window.fastdaw;
    const { renderMix } = await import('/src/audio/export.ts');
    const p = structuredClone(app.project);
    for (const t of p.tracks) t.clips = t.clips.map((c) => ({ ...c, duration: 10 }));
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      await renderMix(p, app.engine.buffers, 48000);
      runs.push((performance.now() - t0) / 1000 / 10.5);
    }
    runs.sort((a, b) => a - b);
    return runs[1] * 100;
  });
}

async function fps(view) {
  const cdp = await page.context().newCDPSession(page);
  const res = await page.evaluate(async (view) => {
    const app = window.fastdaw;
    app.ui.view = view;
    app.emit(true);
    await app.engine.resume();
    app.engine.play(app.project, 0);
    await new Promise((r) => setTimeout(r, 300));
    return true;
  }, view);
  void res;
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const r = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const times = [];
        const t0 = performance.now();
        const f = (t) => {
          times.push(t);
          if (t - t0 < 4000) requestAnimationFrame(f);
          else {
            const gaps = times.slice(1).map((x, i) => x - times[i]);
            gaps.sort((a, b) => a - b);
            resolve({ fps: (times.length - 1) / ((times.at(-1) - times[0]) / 1000), p95: gaps[Math.floor(gaps.length * 0.95)] });
          }
        };
        requestAnimationFrame(f);
      }),
  );
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.evaluate(() => window.fastdaw.engine.stop());
  await cdp.detach();
  return r;
}

console.log(`Chromium ${browser.version()}, ${throttle}x CPU-Drossel für die Bildrate`);
console.log('Spuren | Audio flach | Audio EQ+Comp | Mixer fps (p95 ms) | Edit fps (p95 ms)');
for (const n of COUNTS) {
  await setup(n, false);
  const flat = await audioLoad();
  await setup(n, true);
  const dsp = await audioLoad();
  const mix = await fps('mix');
  const edit = await fps('edit');
  console.log(
    `${String(n).padStart(6)} | ${flat.toFixed(1).padStart(10)} % | ${dsp.toFixed(1).padStart(12)} % | ` +
      `${mix.fps.toFixed(0).padStart(4)} (${mix.p95.toFixed(0)}) | ${edit.fps.toFixed(0).padStart(4)} (${edit.p95.toFixed(0)})`,
  );
}
await browser.close();
