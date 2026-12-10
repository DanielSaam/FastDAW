// Ruhelast der Oberfläche: wie viel Rechenzeit verbraucht die App, wenn nichts läuft?
// (Akku und Wärme auf dem Handy.) 8 Spuren, Transport steht, CPU per CDP 6x gedrosselt.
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
const { chromium } = playwright;
const url = process.argv[2] ?? 'http://localhost:5173/';
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 891, height: 411 }, hasTouch: true });
await page.goto(url);
await page.waitForFunction(() => window.fastdaw && !window.fastdaw.loading);
await page.evaluate(async () => {
  const app = window.fastdaw;
  const model = await import('/src/model.ts');
  const p = model.createProject(); p.tracks = [];
  for (let i = 0; i < 8; i++) p.tracks.push(model.createTrack(i));
  app.project = p; app.changed?.(true);
});
const cdp = await page.context().newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
await cdp.send('Performance.enable');
const measure = async (label) => {
  await page.waitForTimeout(1500);
  const get = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const a = await get(); await page.waitForTimeout(4000); const b = await get();
  const busy = (b.TaskDuration - a.TaskDuration) / 4;
  console.log(label, 'main-thread busy', (busy * 100).toFixed(1) + '% (throttled 6x)', 'script', ((b.ScriptDuration - a.ScriptDuration) / 4 * 100).toFixed(1) + '%');
};
await page.evaluate(() => { window.fastdaw.ui.view = 'edit'; window.fastdaw.emit(true); });
await measure('edit idle');
await page.evaluate(() => { window.fastdaw.ui.view = 'mix'; window.fastdaw.emit(true); });
await measure('mix idle');
await page.locator('.topbar .view-mst').tap();
await measure('console idle');
await browser.close();
