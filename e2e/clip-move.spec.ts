// Clips zwischen Spuren ziehen (Stereo-Spuren in einem Ordner, Grid an): Überschreiben, Undo,
// Zurückziehen und der Abbruch durch einen zweiten Finger (Handballen, Pinch-Zoom).
import { test, expect, type Daw } from './fixtures';
import type { Page } from '@playwright/test';

/** Hi-Hat, Kick und Snare als Stereo-Loops ab Takt 9 (16 s) auf drei Spuren in einem Ordner. */
async function drums(daw: Daw, page: Page): Promise<{ kick: string; snare: string }> {
  await daw.top('Session-Menü');
  await page.locator('.panel [data-act=new]').tap();
  await page.locator('.rename-input').fill('Drums');
  await page.locator('.rename-box button[type=submit]').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.project.name)).toBe('Drums');
  await daw.importAudio([
    { name: 'hihat.wav', tone: { seconds: 8, freq: 0, amp: 0.5, pulseBpm: 240, channels: 2 } },
    { name: 'kick.wav', tone: { seconds: 8, freq: 0, amp: 0.5, pulseBpm: 120, channels: 2 } },
    { name: 'snare.wav', tone: { seconds: 8, freq: 0, amp: 0.5, pulseBpm: 60, channels: 2 } },
  ]);
  await page.evaluate(() => {
    const app = window.fastdaw;
    for (const t of app.project.tracks) for (const c of t.clips) c.start = 16;
    app.changed(true);
    app.createFolder('Drums', false, app.project.tracks.filter((t) => t.clips.length).map((t) => t.id));
    app.setGridValue('1/8');
  });
  const ts = await daw.tracks();
  const kick = ts.find((t) => t.clips[0]?.name === 'kick')!;
  const snare = ts.find((t) => t.clips[0]?.name === 'snare')!;
  expect(kick.stereo && snare.stereo).toBe(true);
  await daw.top('Grabber: Clips verschieben');
  await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.edit-scroller')!;
    sc.scrollLeft = 14 * window.fastdaw.ui.pxPerSec;
  });
  return { kick: kick.name, snare: snare.name };
}

const names = async (daw: Daw, track: string) => (await daw.track(track)).clips.map((c) => c.name);

test('Clip auf eine andere Spur ziehen: überschreibt, Undo holt den alten Clip zurück', async ({ daw, page }) => {
  const { kick, snare } = await drums(daw, page);
  const before = await daw.projectJson();
  const a = await daw.at(kick, 18);
  const b = await daw.at(snare, 18);
  await daw.drag(a, b);
  expect(await names(daw, kick)).toEqual([]);
  expect(await names(daw, snare)).toEqual(['kick']);

  // Zurückziehen geht, der überschriebene Snare-Clip bleibt aber weg (wie in Pro Tools) …
  await daw.drag(b, a);
  expect(await names(daw, kick)).toEqual(['kick']);
  expect(await names(daw, snare)).toEqual([]);
  // … bis Undo: zwei Schritte zurück ist alles wie vorher
  await daw.top('Rückgängig (Strg+Z)');
  await expect.poll(() => names(daw, snare)).toEqual(['kick']);
  await daw.top('Rückgängig (Strg+Z)');
  await expect.poll(() => daw.projectJson()).toBe(before);
  await expect(page.locator('.clip', { hasText: 'snare' })).toBeVisible();
});

test('Zweiter Finger während des Clip-Drags: Clip springt zurück, nichts liegt übereinander', async ({ daw, page }) => {
  const { kick, snare } = await drums(daw, page);
  const before = await daw.projectJson();
  const a = await daw.at(kick, 18);
  const b = await daw.at(snare, 18);
  const cdp = await page.context().newCDPSession(page);
  const pts = (...p: { x: number; y: number }[]) => p.map(({ x, y }, i) => ({ x, y, id: i + 1, radiusX: 4, radiusY: 4, force: 1 }));
  // Kick mit einem Finger auf die Snare-Spur ziehen …
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(a) });
  for (let i = 1; i <= 10; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts({ x: a.x, y: a.y + ((b.y - a.y) * i) / 10 }) });
  }
  expect(await names(daw, snare)).toEqual(['snare', 'kick']);
  // … dann kommt ein zweiter Finger dazu (Handballen), beide gehen hoch
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(b, { x: 700, y: 300 }) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(350);

  // Der Drag ist abgebrochen: Kick wieder auf seiner Spur, Snare unangetastet, kein Undo-Schritt nötig
  expect(await names(daw, kick)).toEqual(['kick']);
  expect(await names(daw, snare)).toEqual(['snare']);
  expect(await daw.projectJson()).toBe(before);
  await expect(page.locator(`.track-row:has(.th-name:text-is("${snare}")) .clip`)).toHaveCount(1);
  await expect(page.locator(`.track-row:has(.th-name:text-is("${kick}")) .clip`)).toHaveText(/kick/);

  // Danach lässt sich der Clip ganz normal weiter verschieben
  const c = await daw.at(kick, 18);
  const px = await page.evaluate(() => window.fastdaw.ui.pxPerSec);
  await daw.drag(c, { x: c.x + 2 * px, y: c.y });
  expect((await daw.track(kick)).clips[0].start).toBeCloseTo(18, 3);
});

test('Edit-Gruppe: zweiter Finger setzt auch die mitgezogenen Clips zurück', async ({ daw, page }) => {
  const { kick, snare } = await drums(daw, page);
  await page.evaluate(
    ([k, s]) => {
      const app = window.fastdaw;
      const ids = app.project.tracks.filter((t) => t.name === k || t.name === s).map((t) => t.id);
      app.createGroup('Drums', ids);
    },
    [kick, snare],
  );
  const before = await daw.projectJson();
  const a = await daw.at(kick, 18);
  const px = await page.evaluate(() => window.fastdaw.ui.pxPerSec);
  const cdp = await page.context().newCDPSession(page);
  const pts = (...p: { x: number; y: number }[]) => p.map(({ x, y }, i) => ({ x, y, id: i + 1, radiusX: 4, radiusY: 4, force: 1 }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(a) });
  for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts({ x: a.x + (px * i) / 10, y: a.y }) });
  expect((await daw.track(snare)).clips[0].start).toBeCloseTo(17, 1);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts({ x: a.x + px, y: a.y }, { x: 700, y: 300 }) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(350);
  expect(await daw.projectJson()).toBe(before);
});
