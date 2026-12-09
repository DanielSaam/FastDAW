// CPU-Messung je FX-Modul.
//
// Aufruf (Dev-Server muss laufen: npx vite --port 5173):
//   node scripts/bench-fx.mjs [url]
//
// Rendert 20 s Stereo-Signal (Ton + Rauschen in Schüben) offline durch ein Rack mit genau einem
// Modul in Grundstellung und zieht die Zeit eines leeren Racks ab. Ergebnis in Prozent eines
// Desktop-CPU-Kerns (Median aus 5 Läufen): 1 % heißt, das Modul braucht 1 % der Echtzeit.
// Auf einem Mittelklasse-Handy grob mal 3 bis 5 rechnen.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-tools/node_modules/playwright');
}

const url = process.argv[2] ?? 'http://localhost:5173/';
const browser = await playwright.chromium.launch();
const page = await browser.newPage();
await page.goto(url);
await page.waitForFunction(() => 'fastdaw' in window);

const res = await page.evaluate(async () => {
  const { FX_REGISTRY, createUnit } = await import('/src/fx/registry.ts');
  const { FxRack } = await import('/src/audio/fxrack.ts');
  const { loadMasterDsp } = await import('/src/audio/masterchain.ts');
  const SR = 48000;
  const SECONDS = 20;
  const src = new AudioBuffer({ length: SR * SECONDS, sampleRate: SR, numberOfChannels: 2 });
  let seed = 7;
  for (let c = 0; c < 2; c++) {
    const d = src.getChannelData(c);
    for (let k = 0; k < d.length; k++) {
      const t = k / SR;
      seed = (seed * 16807) % 2147483647;
      const env = t % 0.5 < 0.3 ? Math.exp(-(t % 0.5) * 6) : 0.01;
      d[k] = env * (0.5 * Math.sin(2 * Math.PI * (140 + c * 3) * t) + 0.2 * (seed / 2147483647 - 0.5));
    }
  }
  async function render(type, params) {
    const ctx = new OfflineAudioContext(2, SR * SECONDS, SR);
    await loadMasterDsp(ctx);
    const rack = new FxRack(ctx, type ? [createUnit(type, params)] : []);
    const s = ctx.createBufferSource();
    s.buffer = src;
    s.connect(rack.input);
    rack.output.connect(ctx.destination);
    s.start();
    const t0 = performance.now();
    await ctx.startRendering();
    return (performance.now() - t0) / 1000;
  }
  const median = async (type, params) => {
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(await render(type, params));
    runs.sort((a, b) => a - b);
    return runs[2];
  };
  await median(null);
  const base = await median(null);
  const out = [];
  for (const def of FX_REGISTRY) {
    const t = await median(def.type);
    out.push({ name: def.name, pct: (Math.max(0, t - base) / SECONDS) * 100 });
  }
  // Teuerste Stellungen einzelner Module
  for (const [type, params, name] of [
    ['chorus', { mode: 2 }, 'CHORUS (ENS)'],
    ['fet', { ratio: 4, mix: 50 }, 'FET (ALL, MIX 50 %)'],
  ]) {
    const t = await median(type, params);
    out.push({ name, pct: (Math.max(0, t - base) / SECONDS) * 100 });
  }
  return { base: (base / SECONDS) * 100, out };
});
console.log(`Chromium ${browser.version()}, leeres Rack ${res.base.toFixed(2)} %`);
console.log('Modul                 | CPU (% eines Kerns)');
for (const r of res.out) console.log(`${r.name.padEnd(21)} | ${r.pct.toFixed(2)} %`);
await browser.close();
