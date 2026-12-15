// Screenshots des Dateibrowsers: echte App (Vite-Dev-Server 5173), Demo-Session und eine kleine
// Sample-Bibliothek in OPFS.   node mockups/files/shoot.mjs <outdir> [--sizes=phone,portrait,desktop]
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const [out = '/tmp/files', ...rest] = process.argv.slice(2);
const sizesArg = rest.find((a) => a.startsWith('--sizes='));
const sizes = (sizesArg ? sizesArg.slice(8) : 'phone,portrait,desktop').split(',');
const SIZE = { phone: [891, 411], portrait: [411, 891], desktop: [1440, 900] };
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

async function setup(page) {
  await page.goto('http://localhost:5173/');
  await page.waitForFunction(() => window.fastdaw && !window.fastdaw.loading);
  await page.evaluate(async () => {
    const app = window.fastdaw;
    const model = await import('/src/model.ts');
    const sr = app.engine.ctx.sampleRate;
    const p = model.createProject();
    p.tracks = [];
    ['Kick', 'Snare', 'Bass', 'Gitarre', 'Gesang'].forEach((n, i) => {
      const t = model.createTrack(i, false);
      t.name = n;
      const id = 'demo' + i;
      const len = sr * 20;
      const buf = new AudioBuffer({ length: len, sampleRate: sr, numberOfChannels: 1 });
      const d = buf.getChannelData(0);
      const beat = sr * 0.5;
      for (let k = 0; k < len; k++) {
        const ph = (k % beat) / beat;
        const env = i < 2 ? Math.exp(-ph * (i ? 14 : 9)) : 0.5 + 0.5 * Math.sin((k / sr) * (0.7 + i * 0.3));
        const tone = i === 1 ? Math.random() * 2 - 1 : Math.sin(k * (0.004 + i * 0.003) + Math.sin(k * 0.0007));
        d[k] = 0.55 * env * tone;
      }
      app.engine.buffers.set(id, buf);
      t.clips = i === 1 ? [] : [{ id: 'c' + i, bufferId: id, name: n, start: i === 4 ? 4 : 0, offset: 0, duration: i === 4 ? 12 : 16 }];
      p.tracks.push(t);
    });
    app.project = p;
    app.ui.view = 'edit';
    app.ui.selectedTrackId = p.tracks[1].id;
    app.changed(true);
    app.emit(true);

    // Sample-Bibliothek: ein paar Ordner mit erzeugten WAV-Dateien
    const wav = (seconds, f) => {
      const n = Math.round(44100 * seconds);
      const b = new ArrayBuffer(44 + n * 2);
      const v = new DataView(b);
      const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      s(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 44100, true); v.setUint32(28, 88200, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, f(i / 44100))) * 32000, true);
      return b;
    };
    const kick = (t) => Math.sin(2 * Math.PI * (50 + 120 * Math.exp(-t * 30)) * t) * Math.exp(-t * 7);
    const snare = (t) => (Math.random() * 2 - 1) * Math.exp(-t * 14) * 0.8 + Math.sin(2 * Math.PI * 190 * t) * Math.exp(-t * 20) * 0.4;
    const hat = (t) => (Math.random() * 2 - 1) * Math.exp(-t * 40) * 0.6;
    const loop = (t) => kick(t % 0.5) * 0.9 + (Math.floor(t / 0.5) % 2 ? snare(t % 0.5) * 0.6 : 0) + hat(t % 0.25) * 0.3;
    const pad = (t) => 0.3 * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 277 * t) + Math.sin(2 * Math.PI * 330 * t)) * Math.min(1, t * 2) * Math.min(1, (4 - t) * 2);
    const files = {
      'Drums/Kick 01.wav': [0.6, kick],
      'Drums/Kick 02 Tight.wav': [0.4, (t) => kick(t * 1.3)],
      'Drums/Snare 01.wav': [0.5, snare],
      'Drums/Snare 02 Rim.wav': [0.3, (t) => snare(t * 1.6)],
      'Drums/HiHat Closed.wav': [0.2, hat],
      'Drums/HiHat Open.wav': [0.8, (t) => hat(t * 0.25)],
      'Drums/Clap.wav': [0.4, (t) => snare(t * 1.2) * (1 - (t * 40) % 1)],
      'Drums/Tom Low.wav': [0.7, (t) => Math.sin(2 * Math.PI * (90 + 60 * Math.exp(-t * 20)) * t) * Math.exp(-t * 5)],
      'Loops/Beat 120 BPM.wav': [4, loop],
      'Loops/Beat Half-Time 90 BPM.wav': [5.33, (t) => loop(t * 0.75)],
      'Pads/Pad Amoll.wav': [4, pad],
      'Vocals/Ah Chor.wav': [2.5, (t) => 0.5 * Math.sin(2 * Math.PI * 440 * t + 3 * Math.sin(2 * Math.PI * 5 * t)) * Math.min(1, t * 4) * Math.min(1, (2.5 - t) * 3)],
      'FX/Riser.wav': [3, (t) => (Math.random() * 2 - 1) * (t / 3) * 0.7],
      'FX/Impact.wav': [2, (t) => Math.sin(2 * Math.PI * 40 * t) * Math.exp(-t * 2) + (Math.random() * 2 - 1) * Math.exp(-t * 6) * 0.5],
    };
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('samples', { create: true });
    for (const [path, [sec, f]] of Object.entries(files)) {
      const [dir, name] = path.split('/');
      const d = await root.getDirectoryHandle(dir, { create: true });
      const w = await (await d.getFileHandle(name, { create: true })).createWritable();
      await w.write(wav(sec, f));
      await w.close();
    }
  });
  await page.waitForTimeout(200);
}

for (const size of sizes) {
  const [w, h] = SIZE[size];
  const touch = size !== 'desktop';
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await setup(page);
  await page.locator('.rc-files').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/1-orte-${size}.png` });
  await page.locator('.files-row.place.library').click();
  await page.waitForTimeout(300);
  await page.locator('.files-row.dir', { hasText: 'Drums' }).click();
  await page.waitForTimeout(300);
  await page.locator('.files-row.file', { hasText: 'Snare 01' }).click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/2-ordner-${size}.png` });
  // Datei am Griff auf die leere Snare-Spur ziehen (Maus, damit es auch ohne Touch-Hilfen geht)
  const grip = page.locator('.files-row.sel .files-grip');
  const g = await grip.boundingBox();
  const lane = await page.locator('.lanes .lane').nth(1).boundingBox();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  const tx = lane.x + 160;
  const ty = lane.y + lane.height / 2;
  for (let i = 1; i <= 8; i++) await page.mouse.move(g.x + ((tx - g.x) * i) / 8, g.y + ((ty - g.y) * i) / 8);
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${out}/3-ziehen-${size}.png` });
  await page.mouse.up();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/4-abgelegt-${size}.png` });
  // SYNC: Playback läuft, Loop im Session-Tempo vorhören
  await page.evaluate(async () => {
    const a = window.fastdaw;
    await a.setBpm(100);
    await a.engine.resume();
    a.togglePlay();
  });
  await page.locator('.files-back').click();
  await page.locator('.files-row.dir', { hasText: 'Loops' }).click();
  await page.locator('.files-row.file', { hasText: 'Beat 120' }).click();
  await page.waitForTimeout(1800);
  await page.screenshot({ path: `${out}/5-sync-${size}.png` });
  await page.evaluate(() => window.fastdaw.stop());
  await ctx.close();
}
await browser.close();
