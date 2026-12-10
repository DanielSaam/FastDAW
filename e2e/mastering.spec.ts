// Mastering-Konsole: vom Master-Schild im Mixer öffnen, Regler drehen, am Export nachmessen.
import { test, expect } from './fixtures';
import { level } from './wav';

test('Mastering-Konsole: öffnen, Trim und EQ drehen, Lautheit messen, Vergleich', async ({ daw, page }) => {
  await daw.importAudio([{ name: 'tone.wav', tone: { seconds: 6, freq: 440, amp: 0.2 } }]);
  const base = await daw.bounceToDisk();

  await daw.view('mix');
  await page.locator('.master-plate').tap();
  const con = page.getByRole('dialog', { name: 'Mastering-Konsole' });
  await expect(con).toBeVisible();
  await expect(con).toHaveAttribute('data-form', 'land');

  // INPUT-Trim hoch: der Export wird um genau den Trim-Wert lauter
  await daw.turn(con.locator('.mc-input .rotary-skirt').first(), -40);
  const trim = await page.evaluate(() => window.fastdaw.project.master.input.trim);
  expect(trim).toBeGreaterThan(1);
  expect(trim).toBeLessThan(10);
  const back = con.getByRole('button', { name: 'Zurück zum Mixer' });
  await back.tap();
  await expect(con).toBeHidden();
  const louder = await daw.bounceToDisk();
  expect(level(louder, 1, 5).rmsDb - level(base, 1, 5).rmsDb).toBeCloseTo(trim, 0);

  await page.locator('.master-plate').tap();
  await expect(con).toBeVisible();

  // EQ: HIGH-Band anheben landet im Modell und in der Kurve des Projekts
  await daw.turn(con.locator('.mc-band').nth(4).locator('.rotary-skirt').first(), -40);
  expect(await page.evaluate(() => window.fastdaw.project.master.eq.bands[3].gain)).toBeGreaterThan(0);

  // Abspielen: die Lautheitsanzeige zeigt einen Wert
  await con.getByRole('button', { name: 'Wiedergabe' }).tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.playing)).toBe(true);
  await page.waitForTimeout(3000);
  await expect(con.locator('.v-i')).toHaveText(/^-\d+\.\d$/);

  // VERGLEICH: Master umgehen, gleich laut
  await con.locator('.mc-cmp').tap();
  expect(await page.evaluate(() => window.fastdaw.compareDb)).not.toBeNull();
  await expect(con.locator('.mc-cmp')).toHaveClass(/on/);

  await con.getByRole('button', { name: 'Stopp' }).tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.playing)).toBe(false);

  // Zurück zum Mixer
  await back.tap();
  await expect(con).toBeHidden();
});
