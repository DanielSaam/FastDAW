// CPU des großen Synths (KOLOSS) im Browser, wie auf einem schwachen Handy: Chromium mit
// CDP-CPU-Drosselung 6x. Je Preset 8 gehaltene Noten (Bass: 1), 2 s Audio im 128er-Takt des
// AudioWorklets. Ausgabe: Prozent der Echtzeit (100 % = Audio-Thread voll).
//
//   npx vite --port 5173 &   node scripts/bench-koloss.mjs [drossel=6]
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-tools/node_modules/playwright');
}
const { chromium } = playwright;

{
  const rate = Number(process.argv[2] ?? 6);
  const b = await chromium.launch();
  const page = await b.newPage();
  await page.goto('http://localhost:5173/');
  await page.waitForFunction(() => window.fastdaw);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
  const rows = await page.evaluate(async () => {
    const { KolossEngine } = await import('/src/midi/koloss/engine.ts');
    const { KOLOSS_PRESETS } = await import('/src/midi/koloss/presets.ts');
    const sr = 48000, out = [];
    for (const pr of KOLOSS_PRESETS.filter((p) => p.cat !== 'KLASSIK')) {
      const e = new KolossEngine(pr.p, sr, 120);
      const poly = pr.p.mono ? 1 : Math.min(8, pr.p.poly);
      for (let i = 0; i < poly; i++) e.noteOn(48 + i * 3, 0.8);
      const L = new Float32Array(128), R = new Float32Array(128);
      for (let i = 0; i < 200; i++) e.render(L, R, 0, 128);
      const blocks = Math.ceil((sr * 2) / 128);
      const t0 = performance.now();
      for (let i = 0; i < blocks; i++) e.render(L, R, 0, 128);
      out.push([pr.name, poly, ((performance.now() - t0) / 2000) * 100]);
    }
    return out;
  });
  rows.sort((a, c) => c[2] - a[2]);
  for (const [n, v, pc] of rows) console.log(`${n.padEnd(18)} ${String(v).padStart(2)} St.  ${pc.toFixed(1).padStart(5)} %`);
  const avg = rows.reduce((s, r) => s + r[2], 0) / rows.length;
  console.log(`Mittel ${avg.toFixed(1)} %  (Drossel ${rate}x)`);
  await b.close();
}
