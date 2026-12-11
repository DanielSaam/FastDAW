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

test('Mastering: MST-Taste, Preset laden und speichern, AUTO-Vorschlag auf B', async ({ daw, page }) => {
  await daw.importAudio([{ name: 'tone.wav', tone: { seconds: 12, freq: 110, amp: 0.25 } }]);
  // Einstieg aus dem Edit-Fenster über die Taste in der oberen Leiste
  await page.locator('.topbar').getByRole('button', { name: /Mastering-Konsole/ }).tap();
  const con = page.getByRole('dialog', { name: 'Mastering-Konsole' });
  await expect(con).toBeVisible();

  // Werk-Preset laden
  await con.getByRole('button', { name: 'Mastering-Preset' }).tap();
  await page.locator('.popup-menu .menu-item', { hasText: 'RAP LAUT' }).tap();
  const m = () => page.evaluate(() => window.fastdaw.project.master);
  expect((await m()).preset).toBe('RAP LAUT');
  expect((await m()).target).toBe('club');
  await expect(con.locator('.mc-pset span')).toHaveText('RAP LAUT');
  // Drehen macht das Preset "verändert"
  await daw.turn(con.locator('.mc-input .rotary-skirt').first(), -20);
  await expect(con.locator('.mc-pset span')).toHaveText('RAP LAUT *');

  // Als eigenes Preset speichern: steht danach im Menü
  await con.getByRole('button', { name: 'Mastering-Preset' }).tap();
  await page.locator('.popup-menu .menu-item', { hasText: 'als Preset speichern' }).tap();
  await page.locator('.rename-input').fill('MEIN RAP');
  await page.locator('.rename-box button[type=submit]').tap();
  expect((await m()).preset).toBe('MEIN RAP');
  await con.getByRole('button', { name: 'Mastering-Preset' }).tap();
  await expect(page.locator('.popup-menu .menu-item', { hasText: 'MEIN RAP' })).toBeVisible();
  await page.keyboard.press('Escape');

  // AUTO: hört 9 s zu, legt den Vorschlag auf B, die eigene Stellung bleibt auf A
  const before = await m();
  await con.locator('.mc-auto').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.playing)).toBe(true);
  await page.waitForTimeout(9500);
  await con.locator('.mc-auto').tap();
  await expect(con.locator('.mc-toast')).toContainText('Vorschlag liegt auf B');
  const after = await m();
  expect(after.ab.slot).toBe('b');
  expect(after.ab.other!.input.trim).toBe(before.input.trim);
  expect(after.limiter.on).toBe(true);
  expect(after.limiter.ceiling).toBe(-0.3);
  expect(after.preset).toBe('MEIN RAP + AUTO');
  // A zurück: alte Stellung
  await con.locator('.mc-ab-btn[data-ab="a"]').tap();
  expect((await m()).preset).toBe('MEIN RAP');
});
