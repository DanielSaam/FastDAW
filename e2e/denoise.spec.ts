// DENOISER im Rack: LEARN über eine Stelle mit nur Rauschen, das Rauschbild landet im Modul
// (Display zeigt die Kurve), Export und Wiedergabe senken das Rauschen ab.
import { test, expect } from './fixtures';
import { level } from './wav';

test('DENOISER: Rauschen lernen und entfernen', async ({ daw, page }) => {
  await daw.importAudio([{ name: 'hiss.wav', tone: { seconds: 6, freq: 0, amp: 0.02 } }]);
  const [t] = await daw.tracks();
  const raw = await daw.bounceToDisk();
  const before = level(raw, 1, 5).rmsDb;

  await daw.view('mix');
  await daw.strip(0).locator('.fx-module').tap();
  const rack = page.getByRole('dialog', { name: 'FX-Rack' });
  await rack.getByRole('button', { name: 'Effekt einsetzen' }).first().tap();
  await page.locator('.fx-pick', { hasText: /DENOISER/ }).tap();
  await expect.poll(() => page.evaluate((id) => window.fastdaw.track(id)!.fx.map((f) => f.type), t.id)).toEqual(['denoise']);
  const unit = rack.locator('.fx-skin-denoise');
  await expect(unit.locator('.fx-dn-state')).toHaveText('AUTO');
  await page.screenshot({ path: 'test-results/denoise-rack.png' });

  // LEARN an, Fenster zu, Rauschen abspielen, Stop beendet das Lernen
  await unit.getByRole('button', { name: 'Rauschen lernen' }).tap();
  await expect(unit.locator('.fx-dn-state')).toHaveText('LEARNING …');
  await page.screenshot({ path: 'test-results/denoise-learning.png' });
  const close = () => rack.getByRole('button', { name: 'Schließen' }).first().tap();
  await close();
  await daw.play(0.5, 1.5);
  await expect.poll(() => page.evaluate((id) => window.fastdaw.track(id)!.fx[0].params.prof, t.id)).toBe(1);
  await daw.strip(0).locator('.fx-module').tap();
  await expect(unit.locator('.fx-dn-state')).toHaveText('PROFIL');
  const pts = await unit.locator('.fx-dn-curve').getAttribute('points');
  expect(pts!.split(' ')).toHaveLength(48);
  await page.evaluate(() => window.fastdaw.locate(1));
  await page.keyboard.press('Space');
  await page.waitForTimeout(800);
  await page.screenshot({ path: 'test-results/denoise-profile.png' });
  await page.keyboard.press('Space');
  await close();

  // Export: Rauschen um REDUCTION (15 dB) leiser
  const clean = await daw.bounceToDisk();
  const after = level(clean, 1, 5).rmsDb;
  expect(before - after).toBeGreaterThan(11);
  expect(before - after).toBeLessThan(17);

  // Gespeichert: nach Neuladen ist das Rauschbild noch da, LEARN ist aus
  await page.waitForTimeout(1500);
  await daw.reload();
  const p = await page.evaluate((id) => window.fastdaw.track(id)!.fx[0].params, t.id);
  expect(p.prof).toBe(1);
  expect(p.learn).toBe(0);
  expect(typeof p.n10).toBe('number');
  expect(daw.errors).toEqual([]);
});
