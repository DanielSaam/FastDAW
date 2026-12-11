// Last der Oberfläche auf dem Hauptthread (Akku und Wärme auf dem Handy): in Ruhe (Transport
// steht) und beim Abspielen, je Edit, Mixer und Mastering-Konsole. 12 Spuren mit je einem Clip,
// Handy quer (891x411), CPU per CDP 6x gedrosselt. 100 % = ein gedrosselter Kern voll belegt.
//
// Aufruf (Dev-Server muss laufen: npx vite --port 5173):
//   node scripts/bench-idle.mjs [url]
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-tools/node_modules/playwright');
}
const url = process.argv[2] ?? 'http://localhost:5173/';
const browser = await playwright.chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

async function run(view, playing) {
  const page = await browser.newPage({ viewport: { width: 891, height: 411 }, hasTouch: true });
  await page.goto(url);
  await page.waitForFunction(() => window.fastdaw && !window.fastdaw.loading);
  await page.evaluate(
    async ({ view, playing }) => {
      const app = window.fastdaw;
      const model = await import('/src/model.ts');
      const sr = app.engine.ctx.sampleRate;
      const p = model.createProject();
      p.tracks = [];
      for (let i = 0; i < 12; i++) {
        const t = model.createTrack(i);
        const id = 'idle' + i;
        const buf = new AudioBuffer({ length: sr * 60, sampleRate: sr, numberOfChannels: 1 });
        const d = buf.getChannelData(0);
        for (let k = 0; k < d.length; k++) d[k] = 0.3 * Math.sin(k * 0.01 * (i + 1)) * (0.6 + 0.4 * Math.sin(k / sr));
        app.engine.buffers.set(id, buf);
        t.clips = [{ id: 'c' + i, bufferId: id, name: 'Idle ' + (i + 1), start: 0, offset: 0, duration: 60 }];
        p.tracks.push(t);
      }
      app.project = p;
      app.ui.view = view === 'console' ? 'mix' : view;
      app.changed(true);
      app.emit(true);
      if (playing) {
        await app.engine.resume();
        app.engine.play(app.project, 0);
      }
    },
    { view, playing },
  );
  if (view === 'console') await page.locator('.topbar .view-mst').tap();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
  await cdp.send('Performance.enable');
  // In Ruhe schläft die Bildschleife QUIET_MS (4 s) nach der letzten Änderung (ui/frameloop.ts)
  await page.waitForTimeout(playing ? 1500 : 5000);
  const get = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  // Bilder pro Sekunde nur beim Abspielen zählen (eine eigene rAF-Schleife hielte die Ruhe wach)
  if (playing) await page.evaluate(() => { window.__frames = 0; const f = () => { window.__frames++; requestAnimationFrame(f); }; requestAnimationFrame(f); });
  const a = await get();
  await page.waitForTimeout(4000);
  const b = await get();
  const fps = playing ? ((await page.evaluate(() => window.__frames)) / 4).toFixed(0).padStart(3) : '  -';
  const pct = (k) => (((b[k] - a[k]) / 4) * 100).toFixed(1).padStart(5);
  console.log(`${view.padEnd(8)} ${playing ? 'Wiedergabe' : 'Ruhe     '} | ${pct('TaskDuration')} % | ${pct('ScriptDuration')} % | ${pct('LayoutDuration')} % | ${fps}`);
  await page.close();
}

console.log(`Chromium ${browser.version()}, 6x CPU-Drossel`);
console.log('Ansicht  Zustand    | gesamt  | Skript  | Layout  | Bilder/s');
for (const playing of [false, true]) for (const view of ['edit', 'mix', 'console']) await run(view, playing);
await browser.close();
