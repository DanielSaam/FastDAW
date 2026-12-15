// Screenshots der Optik-Vorschläge: echte App (Vite-Dev-Server 5173) mit Demo-Session, optional
// mit einer Skin-Datei aus mockups/optik/<skin>.css darübergelegt.
//   node mockups/optik/shoot.mjs <skin|base> <outdir> [views...] [--sizes=phone,portrait,desktop]
import { readFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const [skin = 'base', out = '/tmp/optik', ...rest] = process.argv.slice(2);
const sizesArg = rest.find((a) => a.startsWith('--sizes='));
const sizes = (sizesArg ? sizesArg.slice(8) : 'phone,portrait,desktop').split(',');
const views = rest.filter((a) => !a.startsWith('--'));
const ALL = ['edit', 'mix', 'console', 'rack', 'roll', 'koloss'];
const want = views.length ? views : ALL;
const SIZE = { phone: [891, 411], portrait: [411, 891], desktop: [1440, 900], fhd: [1920, 1080], qhd: [2560, 1440] };
mkdirSync(out, { recursive: true });
const css = skin === 'base' ? '' : readFileSync(new URL(`./${skin}.css`, import.meta.url), 'utf8');
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

// Farben, die die App direkt ins Canvas malt (Lineal, Wellenform, Piano Roll): eine Skin kann sie
// im Kommentar /* canvas-map {"selektor":{"alt":"neu"}} */ umfärben (Selektor = Vorfahre der Canvas) – nur für die Vorschau.
const mapMatch = css.match(/canvas-map\s*([\s\S]*?)\s*end-map/);
const canvasMap = mapMatch ? JSON.parse(mapMatch[1]) : {};

async function setup(page) {
  await page.addInitScript((map) => {
    const add = CanvasGradient.prototype.addColorStop;
    CanvasGradient.prototype.addColorStop = function (o, c) {
      return add.call(this, o, map.gradient && c in map.gradient ? map.gradient[c] : c);
    };
    const P = CanvasRenderingContext2D.prototype;
    for (const k of ['fillStyle', 'strokeStyle']) {
      const d = Object.getOwnPropertyDescriptor(P, k);
      Object.defineProperty(P, k, {
        get: d.get,
        set(v) {
          if (typeof v === 'string') {
            const cv = this.canvas;
            for (const sel in map) {
              if (sel === 'gradient') continue;
              if (v in map[sel] && (sel === '*' || (cv.closest ? cv.closest(sel) : null) || (cv.classList && cv.matches(sel)) || (sel === '.wave' && !cv.isConnected))) {
                v = map[sel][v];
                break;
              }
            }
          }
          d.set.call(this, v);
        },
      });
    }
  }, canvasMap);
  await page.goto('http://localhost:5173/');
  await page.waitForFunction(() => window.fastdaw && !window.fastdaw.loading);
  if (css) await page.addStyleTag({ content: css });
  await page.evaluate(async () => {
    const app = window.fastdaw;
    const model = await import('/src/model.ts');
    const reg = await import('/src/fx/registry.ts');
    const sr = app.engine.ctx.sampleRate;
    const p = model.createProject();
    p.tracks = [];
    const names = ['Kick', 'Snare', 'Overheads', 'Bass', 'Gitarre L', 'Gitarre R', 'Gesang', 'Keys'];
    const vols = [-2, -4.5, -8, -3, -6, -6.5, 0, -10];
    const pans = [0, 0.05, 0, 0, -0.7, 0.7, 0, 0.3];
    names.forEach((n, i) => {
      const t = model.createTrack(i, i === 2 || i === 7);
      t.name = n;
      t.volumeDb = vols[i];
      t.pan = pans[i];
      const id = 'demo' + i;
      const len = sr * 40;
      const buf = new AudioBuffer({ length: len, sampleRate: sr, numberOfChannels: 1 });
      const d = buf.getChannelData(0);
      const beat = sr * 0.5;
      for (let k = 0; k < len; k++) {
        const ph = (k % beat) / beat;
        const env = i < 2 ? Math.exp(-ph * (i ? 14 : 9)) : 0.5 + 0.5 * Math.sin(k / sr * (0.7 + i * 0.3));
        const tone = i === 1 || i === 2 ? Math.random() * 2 - 1 : Math.sin(k * (0.004 + i * 0.003) + Math.sin(k * 0.0007));
        d[k] = 0.55 * env * tone;
      }
      app.engine.buffers.set(id, buf);
      t.clips = [{ id: 'c' + i, bufferId: id, name: n + (i === 6 ? ' Take 3' : ''), start: i === 6 ? 4 : 0, offset: 0, duration: i === 6 ? 24 : 36 }];
      if (i === 0 || i === 6 || i === 3) {
        t.eq.on = true;
        t.eq.bands.forEach((b, j) => (b.gain = [3, -2, 1.5, 4][j] ?? 0));
        t.comp.on = true;
      }
      if (i === 6) t.fx = [reg.createUnit('opto'), reg.createUnit('tube'), reg.createUnit('echo')];
      if (i === 3) t.fx = [reg.createUnit('tape')];
      t.sends[0].level = i === 6 ? -8 : i === 2 ? -14 : -60;
      p.tracks.push(t);
    });
    app.project = p;
    app.ui.view = 'edit';
    app.changed(true);
    app.emit(true);
  });
  // Instrument-Spur mit Akkorden
  await page.locator('.add-track:not(.hidden-tracks)').first().click();
  await page.locator('.popup-menu .menu-item', { hasText: /Instrument-Spur/ }).click();
  await page.evaluate(() => {
    const a = window.fastdaw;
    const t = a.project.tracks.find((x) => x.instrument);
    t.name = 'KOLOSS';
    const n = t.clips[0].midi.notes;
    const prog = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]];
    prog.forEach((ch, bar) => ch.forEach((p, j) => n.push({ p, t: bar * 1920 + j * 40, d: 1800, v: 90 + j * 8 })));
    [45, 45, 41, 41, 36, 36, 43, 43].forEach((p, k) => n.push({ p, t: k * 960, d: 700, v: 110 }));
    t.clips[0].duration = 8;
    t.clips[0].name = 'Akkorde';
    a.ui.selectedTrackId = a.project.tracks[0].id;
    a.changed();
    a.emit(true);
  });
  await page.waitForTimeout(200);
  await page.evaluate(() => document.querySelectorAll('.edit-scroller').forEach((e) => (e.scrollTop = 0)));
}

async function play(page) {
  await page.evaluate(async () => {
    const a = window.fastdaw;
    await a.engine.resume();
    a.engine.play(a.project, 2.2);
  });
  await page.waitForTimeout(1600);
}

async function view(page, v) {
  const label = v === 'edit' ? 'Edit-Fenster' : 'Mix-Fenster';
  const b = page.locator('.topbar').getByRole('button', { name: label, exact: true });
  if (await b.isVisible()) await b.click();
  else await page.evaluate((v) => { window.fastdaw.ui.view = v; window.fastdaw.emit(true); }, v);
  await page.waitForTimeout(300);
}

for (const size of sizes) {
  const [w, h] = SIZE[size];
  for (const v of want) {
    const page = await browser.newPage({ viewport: { width: w, height: h }, hasTouch: !['desktop', 'fhd', 'qhd'].includes(size), deviceScaleFactor: 2 });
    page.on('pageerror', (e) => console.error('pageerror', e.message));
    await setup(page);
    try {
      if (v === 'edit') {
        await view(page, 'edit');
        await page.evaluate(() => { const a = window.fastdaw; a.ui.selectedClipId = 'c6'; a.ui.selectedTrackId = a.project.tracks[6].id; a.emit(true); });
        await play(page);
      } else if (v === 'mix') {
        await view(page, 'mix');
        await play(page);
      } else if (v === 'console' || v === 'console-idle') {
        await view(page, 'mix');
        if (v === 'console') await play(page);
        // Mastering-Kette mit einem Werks-Preset einschalten, damit die Module leuchten
        await page.evaluate(async () => {
          const pr = await import('/src/masterpresets.ts');
          const a = window.fastdaw;
          pr.applyPreset(a.project.master, pr.FACTORY_PRESETS.find((p) => /POP/.test(p.name)) ?? pr.FACTORY_PRESETS[1]);
          a.changed();
        });
        await page.evaluate(() => document.querySelector('.topbar .view-mst')?.click());
        await page.waitForTimeout(1500);
      } else if (v === 'rack') {
        await view(page, 'mix');
        await play(page);
        await page.evaluate(() => {
          const strips = [...document.querySelectorAll('.fx-module')];
          (strips.find((s) => s.querySelector('b')?.textContent === '3') ?? strips[0])?.click();
        });
        await page.waitForTimeout(800);
      } else if (['menu', 'trackmenu', 'rename', 'color', 'confirm', 'browser', 'locations', 'grid'].includes(v)) {
        await view(page, 'edit');
        const pick = async (re) => page.locator('.popup-menu .menu-item', { hasText: re }).first().click();
        if (v === 'menu') await page.locator('.topbar .menu-btn').first().click();
        else if (v === 'browser') await page.keyboard.press('Control+o');
        else if (v === 'locations') await page.locator('.rc-markers .rc-btn').last().click();
        else if (v === 'grid') await page.locator('.rc-grid').first().click({ position: { x: 5, y: 5 }, delay: 700 }).catch(() => page.locator('.rc-grid').first().click());
        else {
          await page.locator('.th-name').nth(1).click();
          await page.waitForTimeout(300);
          if (v === 'rename') await pick(/Umbenennen/);
          if (v === 'color') await pick(/Farbe/);
          if (v === 'confirm') await pick(/löschen/i);
        }
        await page.waitForTimeout(700);
      } else if (['eq', 'comp', 'picker', 'narrow', 'master'].includes(v)) {
        await view(page, 'mix');
        await play(page);
        if (v === 'eq') await page.locator('.eq-module').first().click();
        if (v === 'comp') await page.locator('.dyn-module').first().click();
        if (v === 'master') await page.evaluate(() => document.querySelectorAll('.fx-module')[document.querySelectorAll('.fx-module').length - 1].click());
        if (v === 'narrow') await page.locator('.cheek-btn').first().click();
        if (v === 'picker') {
          await page.evaluate(() => [...document.querySelectorAll('.fx-module')].find((s) => s.querySelector('b')?.textContent === '3')?.click());
          await page.waitForTimeout(400);
          await page.locator('.fx-add').first().click();
        }
        await page.waitForTimeout(800);
      } else if (['auto', 'warp', 'takes'].includes(v)) {
        await view(page, 'edit');
        await page.evaluate((v) => {
          const a = window.fastdaw;
          const t = a.project.tracks;
          if (v === 'auto') {
            t[0].auto.volume = [{ t: 0, v: -6 }, { t: 2, v: 0 }, { t: 4, v: -12 }, { t: 6, v: -3 }];
            a.ui.autoView[t[0].id] = 'volume';
            a.ui.autoView[t[1].id] = 'pan';
          }
          if (v === 'warp') { a.ui.selectedClipId = 'c3'; a.ui.selectedTrackId = t[3].id; }
          a.changed();
          a.emit(true);
        }, v);
        await page.waitForTimeout(400);
        if (v === 'warp') await page.locator('.clip-tools [data-act=warp]').first().click();
        await page.waitForTimeout(600);
      } else if (v === 'rec') {
        await page.evaluate(() => { window.fastdaw.ui.view = 'rec'; window.fastdaw.emit(true); });
        await page.waitForTimeout(600);
      } else if (v === 'synth' || v === 'sampler') {
        await view(page, 'edit');
        await page.evaluate(() => {
          const a = window.fastdaw;
          const t = a.project.tracks.find((x) => x.instrument);
          a.ui.selectedTrackId = t.id;
          a.ui.selectedClipId = t.clips[0].id;
          a.emit(true);
        });
        await page.waitForTimeout(300);
        await page.locator('.clip-tools [data-act=notes]').click();
        await page.waitForTimeout(300);
        await page.locator('.pr-inst').click();
        await page.waitForTimeout(400);
        await page.locator('.inst-panel button', { hasText: v === 'synth' ? 'SYNTH' : 'SAMPLER' }).first().click();
        await page.waitForTimeout(800);
      } else if (v === 'roll' || v === 'koloss') {
        await view(page, 'edit');
        await page.evaluate(() => {
          const a = window.fastdaw;
          const t = a.project.tracks.find((x) => x.instrument);
          a.ui.selectedTrackId = t.id;
          a.ui.selectedClipId = t.clips[0].id;
          a.emit(true);
        });
        await page.waitForTimeout(300);
        await page.locator('.clip-tools [data-act=notes]').click();
        await page.waitForTimeout(500);
        if (v === 'koloss') {
          await page.locator('.pr-inst').click();
          await page.waitForTimeout(600);
        }
      }
      await page.screenshot({ path: `${out}/${v}-${size}.png` });
      console.log('ok', v, size);
    } catch (e) {
      console.error('FAIL', v, size, e.message.split('\n')[0]);
    }
    await page.close();
  }
}
await browser.close();
