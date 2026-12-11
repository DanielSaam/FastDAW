// Mithören: die scharfe Spur hört ihren Eingang (Fake-Mikrofon) durch ihren Kanalzug.
import { test, expect } from './fixtures';

/** Höchster Pegel am Master über etwa 1,5 s (das Fake-Mikrofon piept nur ab und zu) */
async function masterPeak(page: import('@playwright/test').Page): Promise<number> {
  return page.evaluate(async () => {
    const d = new Float32Array(2048);
    let pk = 0;
    for (let i = 0; i < 60; i++) {
      for (const a of window.fastdaw.engine.masterMeters) {
        a.getFloatTimeDomainData(d);
        for (const v of d) pk = Math.max(pk, Math.abs(v));
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return pk;
  });
}

test('Mithören: Auto Input im Stillstand, Fader und Mute wirken, Aus ist still', async ({ daw, page }) => {
  const t1 = (await daw.tracks())[0].name;
  await daw.head(t1).locator('[data-act=rec]').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.micOpen)).toBe(true);
  expect(await masterPeak(page)).toBeLessThan(1e-4);

  // Session-Menü: Mithören Auto
  await daw.top('Session-Menü');
  await page.locator('.panel select[name=monitor]').selectOption('auto');
  await page.locator('.panel-close').first().tap();
  await expect(daw.head(t1).locator('[data-act=rec]')).toHaveClass(/mon/);
  expect(await masterPeak(page)).toBeGreaterThan(0.1);

  // Läuft durch den Kanalzug: Mute der Spur macht das Mithören stumm
  await daw.head(t1).locator('[data-act=mute]').tap();
  await expect.poll(() => masterPeak(page)).toBeLessThan(1e-4);
  await daw.head(t1).locator('[data-act=mute]').tap();

  // Abspielen ohne Aufnahme: Auto Input hört die Spur, nicht den Eingang
  await page.evaluate(() => window.fastdaw.togglePlay());
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.monitorLive())).toBe(false);
  await expect.poll(() => masterPeak(page)).toBeLessThan(1e-4);
  await page.evaluate(() => window.fastdaw.togglePlay());

  // Alt+I schaltet aus
  await page.keyboard.press('Alt+KeyI');
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.monitorMode)).toBe('off');
  await expect.poll(() => masterPeak(page)).toBeLessThan(1e-4);
});
