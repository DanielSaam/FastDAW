// Hochformat am Handy (412 × 915 wie ein Android-Telefon hochkant): zweizeilige Leiste,
// schmale Spurköpfe, Mixer mit Bank-Leiste (4 Kanäle / 1 Kanal groß) und Aufnahme-Ansicht.
import { test, expect } from './fixtures';

test.use({ viewport: { width: 412, height: 915 } });

/** Kein Element ragt seitlich aus dem Bildschirm (sonst wäre es abgeschnitten) */
async function fitsWidth(page: import('@playwright/test').Page, sel: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const w = window.innerWidth;
    return [...document.querySelectorAll<HTMLElement>(sel)]
      .filter((el) => el.offsetParent !== null)
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < -1 || r.right > w + 1;
      })
      .map((el) => `${el.className} ${el.textContent?.trim().slice(0, 20)}`);
  }, sel);
}

test('Hochformat: Leiste und Spurköpfe passen, alle Spurtasten erreichbar', async ({ daw, page }) => {
  await daw.ready();
  // Leiste: alle Tasten im Bild, nichts muss seitlich gescrollt werden
  expect(await fitsWidth(page, '.topbar button, .topbar .counter')).toEqual([]);
  await expect(page.locator('.topbar').getByRole('button', { name: 'Aufnahme-Ansicht' })).toBeVisible();

  // Spurkopf 124 px, darin Name, R/S/M/FX und Ansicht/Automation
  const head = page.locator('.track-head').first();
  expect((await head.boundingBox())!.width).toBe(124);
  const hb = (await head.boundingBox())!;
  for (const sel of ['.th-name', '.mini.rec', '.mini.solo', '.mini.mute', '.mini.fx', '.th-view', '.th-auto']) {
    const b = (await head.locator(sel).boundingBox())!;
    expect(b, sel).not.toBeNull();
    expect(b.x >= hb.x && b.x + b.width <= hb.x + hb.width + 0.5, sel).toBe(true);
    expect(b.y >= hb.y && b.y + b.height <= hb.y + hb.height + 0.5, sel).toBe(true);
  }
  // Solo im schmalen Kopf schaltet wirklich
  await head.locator('.mini.solo').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.project.tracks[0].solo)).toBe(true);
});

test('Hochformat-Mixer: 4 Kanäle je Seite, BANK blättert, 1 Kanal groß, Master als eigene Seite', async ({ daw, page }) => {
  await page.evaluate(() => {
    const app = window.fastdaw;
    for (let i = 0; i < 4; i++) app.addTrack();
  });
  await daw.view('mix');
  const strips = page.locator('.console-strips > .strip');
  await expect(strips).toHaveCount(8);
  const visible = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.console-strips > .strip')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left >= -1 && r.right <= window.innerWidth + 1;
      }).length,
    );
  await expect.poll(visible).toBe(4);
  const firstNum = () => page.evaluate(() => {
    const s = [...document.querySelectorAll('.console-strips > .strip')].find((el) => el.getBoundingClientRect().left >= -1);
    return s?.querySelector('.channel-num')?.textContent;
  });
  expect(await firstNum()).toBe('1');
  await page.getByRole('button', { name: 'Nächste Kanäle' }).tap();
  await expect.poll(firstNum).toBe('5');
  // Bank-Leiste zeigt, welche Kanäle im Bild sind
  await expect(page.locator('.rail-ch.on')).toHaveText(['5', '6', '7', '8']);

  // Ein Kanal groß: bleibt beim selben Kanal, Kanalzug so breit wie der Bildschirm
  await page.locator('.bank-one').tap();
  await expect(page.locator('.mix-window')).toHaveClass(/mv-one/);
  await expect.poll(firstNum).toBe('5');
  const big = (await strips.nth(4).boundingBox())!;
  expect(big.width).toBeGreaterThan(400);
  // Der Fader ist deutlich länger als im Querformat
  expect((await strips.nth(4).locator('.fader-travel').boundingBox())!.height).toBeGreaterThan(300);
  // Fader bedienen geht auch in der großen Ansicht
  await daw.fader(strips.nth(4), -40);
  expect(await page.evaluate(() => window.fastdaw.project.tracks[4].volumeDb)).toBeGreaterThan(0);

  // Master über die Bank-Leiste anspringen
  await page.locator('.rail-master').tap();
  await expect.poll(() => page.evaluate(() => {
    const r = document.querySelector('.strip-master')!.getBoundingClientRect();
    return r.left >= -2 && r.right <= window.innerWidth + 2;
  })).toBe(true);
  // Die Kanalknöpfe scrollen in der Leiste, die Bank-Tasten selbst bleiben im Bild
  expect(await fitsWidth(page, '.mix-bank .bank-btn')).toEqual([]);
});

test('Aufnahme-Ansicht: Spur wählen, aufnehmen, Clip landet auf der Spur; quer zurück ins Edit-Fenster', async ({ daw, page }) => {
  await daw.top('Aufnahme-Ansicht');
  await expect(page.locator('.rec-view')).toBeVisible();
  await expect(page.locator('.rv-empty')).toHaveText('Oben eine Spur wählen');
  await page.locator('.rv-track-btn').tap();
  await daw.menuPick(/^Audio 2$/);
  await expect(page.locator('.rv-track-btn')).toHaveText(/Audio 2/);
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.micOpen)).toBe(true);

  await page.locator('.rv-big').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.recording)).toBe(true);
  await expect(page.locator('.rv-live')).toBeVisible();
  await page.waitForTimeout(1500);
  await page.locator('.rv-big').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.recording)).toBe(false);
  const t = await daw.track('Audio 2');
  expect(t.clips).toHaveLength(1);
  expect(t.clips[0].duration).toBeGreaterThan(1);
  await expect(page.locator('.rv-take')).toHaveCount(1);

  // Ins Querformat gedreht: die Aufnahme-Ansicht gibt es dort nicht
  await page.setViewportSize({ width: 780, height: 360 });
  await expect.poll(() => page.evaluate(() => window.fastdaw.ui.view)).toBe('edit');
  await expect(page.locator('.topbar').getByRole('button', { name: 'Aufnahme-Ansicht' })).toBeHidden();
  await expect(page.locator('.track-head').first()).toHaveCSS('width', '172px');
});

test('Hochformat: Piano Roll mit zweizeiliger Leiste, Instrument-Fenster als Bottom-Sheet', async ({ daw, page }) => {
  await daw.ready();
  await page.locator('.add-track:not(.hidden-tracks)').tap();
  await daw.menuPick(/Instrument-Spur/);
  await page.locator('.clip-tools [data-act=notes]').tap();
  await expect(page.locator('.piano-roll')).toBeVisible();
  // Alle Tasten der Leiste im Bild, Werkzeuge in der zweiten Zeile
  expect(await fitsWidth(page, '.pr-bar button, .pr-lcd')).toEqual([]);
  const close = (await page.locator('.pr-close').boundingBox())!;
  const tool = (await page.locator('.pr-tool').first().boundingBox())!;
  expect(tool.y).toBeGreaterThan(close.y + close.height - 1);
  // Gitter bekommt den Großteil der Höhe
  const grid = (await page.locator('.pr-grid').boundingBox())!;
  expect(grid.height).toBeGreaterThan(500);

  await page.locator('.pr-inst').tap();
  const panel = page.locator('.inst-panel');
  await expect(panel).toBeVisible();
  expect(await fitsWidth(page, '.inst-panel button, .inst-panel .rotary-body, .inst-lcd')).toEqual([]);
  // Unten angedockt, die obere Hälfte der Noten bleibt sichtbar, Klaviatur ganz im Bild
  const pb = (await panel.boundingBox())!;
  expect(Math.round(pb.y + pb.height)).toBe(915);
  expect(pb.y).toBeGreaterThan(915 * 0.25);
  const kb = (await page.locator('.inst-keys').boundingBox())!;
  expect(kb.y + kb.height).toBeLessThanOrEqual(915);
});
