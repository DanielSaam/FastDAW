// Song 2: drei Spuren importieren und im Mixer mischen. Jede Änderung wird über
// Bounce to Disk am Audio nachgemessen (Pegel, Frequenz, Hall-Ausklang).
import { test, expect } from './fixtures';
import { level, zeroCrossFreq } from './wav';

test('Mix: Fader, Solo, EQ, Kompressor, Rack, Sends, Mute bis zum Export', async ({ daw, page }) => {
  await daw.importAudio([
    { name: 'bass.wav', tone: { seconds: 8, freq: 110, amp: 0.3 } },
    { name: 'keys.wav', tone: { seconds: 8, freq: 440, amp: 0.2 } },
    { name: 'drums.wav', tone: { seconds: 8, freq: 0, amp: 0.25, pulseBpm: 120 } },
  ]);
  const [bass, keys, drums] = await daw.tracks();
  expect([bass, keys, drums].map((t) => t.clips[0]?.name)).toEqual(['bass', 'keys', 'drums']);

  const base = await daw.bounceToDisk();
  expect(base.duration).toBeCloseTo(8, 0);
  expect(level(base).clipped).toBe(0);
  expect(level(base, 0.5, 7.5).rmsDb).toBeGreaterThan(-25);

  await daw.view('mix');
  // Merge-Fehler im CSS hatte die Mixer-Seitenwange zerstört: sticky muss greifen
  await expect(page.locator('.console-cheek')).toHaveCSS('position', 'sticky');
  const sBass = daw.strip(0), sKeys = daw.strip(1), sDrums = daw.strip(2);

  // --- Solo: nur der Bass ist zu hören ---
  await sBass.locator('.btn-solo').tap();
  await expect(sBass.locator('.btn-solo')).toHaveClass(/on/);
  const solo = await daw.bounceToDisk();
  expect(zeroCrossFreq(solo, 1, 7)).toBeCloseTo(110, -1);
  const soloDb = level(solo, 1, 7).rmsDb;
  // -3-dB-Pan-Law: der Sinus (Effektivwert -13,5 dBFS) liegt in der Mitte auf jeder Seite 3 dB tiefer
  expect(soloDb).toBeCloseTo(-16.5, 0);

  // Pan ganz nach rechts: links Stille, rechts der volle Pegel
  await daw.turn(sBass.locator('.knob-row > .knob .knob-skirt'), -150);
  expect(await page.evaluate((id) => window.fastdaw.track(id)!.pan, bass.id)).toBe(1);
  const right = await daw.bounceToDisk();
  expect(level(right, 1, 7, 0).peakDb).toBeLessThan(-80);
  expect(level(right, 1, 7, 1).rmsDb).toBeCloseTo(-13.5, 0);
  await page.evaluate((id) => ((window.fastdaw.track(id)!.pan = 0), window.fastdaw.changed()), bass.id);

  // --- Fader runterziehen: Pegel sinkt genau um den Fader-Wert ---
  await daw.fader(sBass, 8);
  const vol = (await daw.track(bass.name)).volumeDb;
  expect(vol).toBeLessThan(-3);
  expect(vol).toBeGreaterThan(-30);
  await expect(sBass.locator('.lcd-row .lcd')).toHaveText(vol.toFixed(1));
  const quieter = await daw.bounceToDisk();
  expect(level(quieter, 1, 7).rmsDb - soloDb).toBeCloseTo(vol, 0);

  // --- EQ: Hochpass ganz auf, der 110-Hz-Bass wird deutlich leiser ---
  await sBass.locator('.eq-module').tap();
  const eqPanel = page.getByRole('dialog', { name: 'Kanal-EQ' });
  await expect(eqPanel).toBeVisible();
  await daw.turn(eqPanel.locator('.eq-knob').first(), -200);
  const hpf = (await page.evaluate((id) => window.fastdaw.track(id)!.eq.hpf, bass.id));
  expect(hpf).toBeGreaterThan(200);
  await eqPanel.getByRole('button', { name: 'Schließen' }).tap();
  await expect(eqPanel).toBeHidden();
  const filtered = await daw.bounceToDisk();
  expect(level(filtered, 1, 7).rmsDb).toBeLessThan(level(quieter, 1, 7).rmsDb - 6);
  await sBass.locator('.btn-solo').tap();

  // --- Kompressor auf den Drums ---
  await sDrums.locator('.dyn-module').tap();
  const compPanel = page.getByRole('dialog', { name: 'Kanal-Kompressor' });
  await expect(compPanel).toBeVisible();
  await compPanel.locator('.btn-dynin').tap();
  expect(await page.evaluate((id) => window.fastdaw.track(id)!.comp.on, drums.id)).toBe(true);
  await compPanel.getByRole('button', { name: 'Schließen' }).tap();

  // --- Rack: TUBE DRIVE auf die Keys ---
  await sKeys.locator('.fx-module').tap();
  const rack = page.getByRole('dialog', { name: 'FX-Rack' });
  await expect(rack).toBeVisible();
  await rack.getByRole('button', { name: 'Effekt einsetzen' }).first().tap();
  await page.locator('.fx-pick', { hasText: /TUBE/ }).tap();
  await expect.poll(() => page.evaluate((id) => window.fastdaw.track(id)!.fx.map((f) => f.type), keys.id)).toEqual(['tube']);
  await rack.getByRole('button', { name: 'Schließen' }).first().tap();

  // --- Send A (PLATE) auf den Keys aufdrehen: nach Songende klingt der Hall aus ---
  await daw.turn(sKeys.getByLabel('Send A', { exact: true }), -80);
  const sendA = await page.evaluate((id) => window.fastdaw.track(id)!.sends[0].level, keys.id);
  expect(sendA).toBeGreaterThan(-40);
  const wet = await daw.bounceToDisk();
  expect(wet.duration).toBeGreaterThan(8.5);
  expect(level(wet, 8.1, 8.6).rmsDb).toBeGreaterThan(-60);
  expect(level(wet).clipped).toBe(0);
  expect(level(wet).invalid).toBe(0);

  // --- Mute auf den Drums: Mix wird leiser ---
  const withDrums = level(wet, 1, 7).rmsDb;
  await sDrums.locator('.btn-mute').tap();
  await expect(sDrums.locator('.btn-mute')).toHaveClass(/on/);
  const noDrums = await daw.bounceToDisk();
  expect(level(noDrums, 1, 7).rmsDb).toBeLessThan(withDrums - 0.5);

  await page.screenshot({ path: test.info().outputPath('mix.png') });
});
