// Warp: Loops mit Tempo im Dateinamen passen sich beim Import ans Session-Tempo an und folgen
// späteren Tempowechseln, ohne die Tonhöhe zu ändern.
import { test, expect } from './fixtures';
import { level } from './wav';

const clip = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const c = window.fastdaw.project.tracks.flatMap((t) => t.clips)[0];
    return { start: c.start, duration: c.duration, bufferId: c.bufferId, warp: c.warp ?? null };
  });

test('Loop "… 120 BPM" folgt dem Session-Tempo', async ({ daw, page }) => {
  await page.evaluate(() => window.fastdaw.setBpm(100));
  await daw.importAudio([{ name: 'Ghosthack Drum Loop 120 BPM.wav', tone: { seconds: 4, freq: 0, amp: 0.6, pulseBpm: 120, channels: 2 } }]);

  // Auto-Warp beim Import: 2 Takte bei 120 → 2 Takte bei 100 = 4,8 s, Modus BEATS wegen "Drum"
  await expect.poll(async () => (await clip(page)).warp?.at).toBe(100);
  let c = await clip(page);
  expect(c.warp).toMatchObject({ bpm: 120, mode: 'beats' });
  expect(c.duration).toBeCloseTo(4.8, 2);
  await expect(page.locator('.clip-warp')).toHaveText('W 120');
  await page.screenshot({ path: 'test-results/warp-edit.png' });

  // Dialog über die WARP-Taste am Clip: auf TONES umschalten
  await page.locator('.clip-tools [data-act=warp]').tap();
  await expect(page.locator('.warp-bpm')).toHaveValue('120');
  await page.screenshot({ path: 'test-results/warp-dialog.png' });
  await page.locator('.warp-mode[data-mode=tones]').tap();
  await page.locator('.warp-actions [data-ok]').tap();
  await expect.poll(async () => (await clip(page)).warp?.mode).toBe('tones');
  expect((await clip(page)).duration).toBeCloseTo(4.8, 2);

  // Tempowechsel: der Loop wird neu gedehnt, Start bleibt auf dem Takt
  await page.evaluate(() => {
    const c = window.fastdaw.project.tracks.flatMap((t) => t.clips)[0];
    c.start = 4.8; // Takt 3 bei 100 BPM
    window.fastdaw.changed(true);
  });
  expect(await page.evaluate(() => window.fastdaw.setBpm(140))).toBe(true);
  c = await clip(page);
  expect(c.warp?.at).toBe(140);
  expect(c.duration).toBeCloseTo((4 * 120) / 140, 2);
  expect(c.start).toBeCloseTo((4.8 * 100) / 140, 3); // immer noch Takt 3

  // Bounce: Achtel-Impulse jetzt im 140er-Raster (Spitzen auf den Achteln, Täler dazwischen)
  const wav = await daw.bounceToDisk();
  const eighth = 30 / 140;
  const on = level(wav, c.start + 4 * eighth, c.start + 4 * eighth + 0.03).rmsDb;
  const off = level(wav, c.start + 4.6 * eighth, c.start + 4.9 * eighth).rmsDb;
  expect(on - off).toBeGreaterThan(12);

  // Undo stellt Tempo und Clip gemeinsam wieder her
  await page.evaluate(() => window.fastdaw.undo());
  expect(await page.evaluate(() => window.fastdaw.project.bpm)).toBe(100);
  expect((await clip(page)).duration).toBeCloseTo(4.8, 2);

  // Neu laden: Warp und Audio bleiben erhalten
  await daw.saved();
  await daw.reload();
  c = await clip(page);
  expect(c.warp).toMatchObject({ bpm: 120, mode: 'tones', at: 100 });
  expect(await page.evaluate((id) => window.fastdaw.engine.buffers.has(id), c.bufferId)).toBe(true);
  expect(daw.errors).toEqual([]);
});

test('Warp von Hand: Tempo aus der Länge geschätzt, Warp aus', async ({ daw, page }) => {
  await daw.importAudio([{ name: 'pad.wav', tone: { seconds: 8, freq: 220, amp: 0.4 } }]);
  expect((await clip(page)).warp).toBeNull();
  await page.locator('.clip-tools [data-act=warp]').tap();
  // 8 s bei 4/4 → 4 Takte à 120 BPM
  await expect(page.locator('.warp-bpm')).toHaveValue('120');
  await page.locator('.warp-step[data-mul="0.5"]').tap();
  await expect(page.locator('.warp-bpm')).toHaveValue('60');
  await page.locator('.warp-step[data-mul="2"]').tap();
  await page.locator('.warp-step[data-add="-1"]').tap();
  await page.locator('.warp-actions [data-ok]').tap();
  await expect.poll(async () => (await clip(page)).warp?.bpm).toBe(119);
  expect((await clip(page)).duration).toBeCloseTo((8 * 119) / 120, 2);
  await page.locator('.clip-tools [data-act=warp]').tap();
  await page.locator('.warp-actions [data-off]').tap();
  await expect.poll(async () => (await clip(page)).warp).toBeNull();
  expect((await clip(page)).duration).toBeCloseTo(8, 3);
  expect(daw.errors).toEqual([]);
});
