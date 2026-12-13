// Ein Fehler in einem Teil der Oberfläche oder beim Abgleich (MIDI, Engine) darf nicht alles
// einfrieren: R wird sofort rot, Zähler und Meter laufen ohne weiteren Klick, und der Fehler steht
// in der Statuszeile (die Desktop-App hat keine Konsole).
import { test, expect } from './fixtures';

test('Fehler beim Abgleich: R wird trotzdem sofort rot, Aufnahme läuft, Meldung sichtbar', async ({ daw, page }) => {
  await page.evaluate(() => {
    const a = window.fastdaw as unknown as { midi: { sync: (p: unknown) => void }; __sync?: (p: unknown) => void };
    const orig = a.midi.sync.bind(a.midi);
    a.__sync = orig;
    a.midi.sync = (p) => {
      orig(p);
      throw new Error('Testfehler im MIDI-Abgleich');
    };
  });
  // Animationsschleife einschlafen lassen (QUIET_MS = 4 s)
  await page.waitForTimeout(4500);
  const t1 = (await daw.tracks())[0].name;
  await daw.head(t1).locator('[data-act=rec]').tap();
  await expect(daw.head(t1).locator('[data-act=rec]')).toHaveClass(/on/);
  await expect(page.locator('.status')).toContainText('Interner Fehler: Testfehler im MIDI-Abgleich');

  await daw.top('Aufnahme');
  await expect(page.locator('.topbar [aria-label=Aufnahme]')).toHaveClass(/on/);
  // Zähler läuft ohne weitere Bedienung
  const counter = page.locator('.topbar .counter');
  const c0 = await counter.textContent();
  await page.waitForTimeout(1200);
  expect(await counter.textContent()).not.toBe(c0);
  // Fehler wieder abstellen; seine Konsolenmeldungen sind gewollt
  await page.evaluate(() => {
    const a = window.fastdaw as unknown as { midi: { sync: (p: unknown) => void }; __sync: (p: unknown) => void };
    a.midi.sync = a.__sync;
  });
  await page.waitForTimeout(200);
  daw.errors.splice(0);
  await daw.top('Stop');
  await expect.poll(async () => (await daw.track(t1)).clips.length, { timeout: 15_000 }).toBe(1);
});
