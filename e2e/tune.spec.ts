// PITCH TUNE im Rack: ein zu hoher Ton (A4 + 45 Cent) wird live und beim Export auf A4 gezogen,
// die Frontplatte zeigt die Zielnote. Tonart/Skala über die Tasten der Frontplatte.
import { test, expect } from './fixtures';
import { zeroCrossFreq } from './wav';

const SHARP = 440 * Math.pow(2, 0.45 / 12);

test('PITCH TUNE: Ton auf die Note ziehen, Anzeige, Skala', async ({ daw, page }) => {
  await daw.importAudio([{ name: 'vocal.wav', tone: { seconds: 6, freq: SHARP, amp: 0.3 } }]);
  const [vocal] = await daw.tracks();
  const raw = await daw.bounceToDisk();
  expect(zeroCrossFreq(raw, 1, 5)).toBeCloseTo(SHARP, 0);

  await daw.view('mix');
  await daw.strip(0).locator('.fx-module').tap();
  const rack = page.getByRole('dialog', { name: 'FX-Rack' });
  await rack.getByRole('button', { name: 'Effekt einsetzen' }).first().tap();
  await page.locator('.fx-pick', { hasText: /PITCH TUNE/ }).tap();
  await expect.poll(() => page.evaluate((id) => window.fastdaw.track(id)!.fx.map((f) => f.type), vocal.id)).toEqual(['tune']);
  const unit = rack.locator('.fx-skin-tune');
  await expect(unit.locator('.fx-p-key .fx-opt')).toHaveCount(12);
  await page.screenshot({ path: 'test-results/tune-rack.png' });
  const close = () => rack.getByRole('button', { name: 'Schließen' }).first().tap();
  await close();

  // Export: Ton sitzt auf 440 Hz
  const tuned = await daw.bounceToDisk();
  expect(Math.abs(zeroCrossFreq(tuned, 1, 5) - 440)).toBeLessThan(1.5);

  // Live: Anzeige zeigt A4 und eine Korrektur nach unten (LED links der Mitte)
  await page.evaluate(() => window.fastdaw.locate(0.5));
  await daw.top('Play');
  await daw.strip(0).locator('.fx-module').tap();
  await expect(unit.locator('.fx-tune-lcd')).toHaveText('A4');
  await page.screenshot({ path: 'test-results/tune-live.png' });
  const lit = await unit.locator('.fx-tune-leds .led').evaluateAll((els) => els.findIndex((e) => e.classList.contains('on')));
  expect(lit).toBeGreaterThanOrEqual(0);
  expect(lit).toBeLessThan(5);
  await close();
  await daw.top('Stop');
  await daw.strip(0).locator('.fx-module').tap();

  // F-Dur hat kein A♯ und kein H: Tonart F, Skala DUR, der Ton bleibt auf A
  await unit.locator('.fx-p-key .fx-opt').nth(5).tap();
  await unit.locator('.fx-p-scale .fx-opt', { hasText: 'DUR' }).tap();
  expect(await page.evaluate((id) => window.fastdaw.track(id)!.fx[0].params, vocal.id)).toMatchObject({ key: 5, scale: 1 });
  expect(daw.errors).toEqual([]);
});
