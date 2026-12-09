// Song 3: mehrere Sessions. Speichern unter, wechseln, Reload, Backup speichern und laden,
// Session löschen, ohne dass geteilte Aufnahmen einer anderen Session verloren gehen.
import { readFile } from 'node:fs/promises';
import { test, expect, type Daw } from './fixtures';
import { level, zeroCrossFreq } from './wav';

async function openBrowser(daw: Daw) {
  await daw.top('Session-Menü');
  await daw.page.locator('.panel [data-act=sessions]').tap();
  const win = daw.page.getByRole('dialog', { name: 'Sessions' });
  await expect(win).toBeVisible();
  return win;
}

async function openSession(daw: Daw, name: string) {
  const win = await openBrowser(daw);
  await win.locator('.sb-row', { has: daw.page.locator('.c-name', { hasText: new RegExp(`^${name}$`) }) }).tap();
  await win.locator('[data-act=open]').tap();
  await expect.poll(() => daw.page.evaluate(() => window.fastdaw.project.name)).toBe(name);
  await daw.ready();
}

async function rename(daw: Daw, name: string) {
  await daw.top('Session-Menü');
  await daw.page.locator('.panel [name=name]').fill(name);
  await daw.page.locator('.panel [name=name]').press('Enter');
  await daw.page.locator('.panel-backdrop:not(.hidden) .panel-close').tap();
  await expect.poll(() => daw.page.evaluate(() => window.fastdaw.project.name)).toBe(name);
}

test('Sessions: speichern unter, wechseln, Backup und Löschen', async ({ daw, page }) => {
  // --- Song A: Bass ---
  await rename(daw, 'Song A');
  await daw.importAudio([{ name: 'bass.wav', tone: { seconds: 4, freq: 110, amp: 0.3 } }]);
  const a = await daw.bounceToDisk();
  expect(zeroCrossFreq(a, 0.5, 3.5)).toBeCloseTo(110, -1);
  const aDb = level(a, 0.5, 3.5).rmsDb;

  // --- Speichern unter "Song B": teilt sich die Bass-Aufnahme mit A ---
  await daw.top('Session-Menü');
  await page.locator('.panel [data-act=saveas]').tap();
  await page.locator('.rename-input').fill('Song B');
  await page.locator('.rename-box button[type=submit]').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.project.name)).toBe('Song B');
  // In B: Keys dazu, Bass leiser
  await page.evaluate(() => {
    window.fastdaw.ui.selectedTrackId = window.fastdaw.project.tracks[1].id;
    window.fastdaw.project.tracks[0].volumeDb = -6;
    window.fastdaw.changed();
  });
  await daw.importAudio([{ name: 'keys.wav', tone: { seconds: 4, freq: 440, amp: 0.2 } }]);
  const b = await daw.bounceToDisk();
  const bDb = level(b, 0.5, 3.5).rmsDb;

  // --- Zurück zu A über den Session-Browser: Inhalt und Klang wie vorher ---
  await openSession(daw, 'Song A');
  expect((await daw.tracks()).filter((t) => t.clips.length)).toHaveLength(1);
  expect(level(await daw.bounceToDisk(), 0.5, 3.5).rmsDb).toBeCloseTo(aDb, 2);

  // --- Reload: die zuletzt offene Session kommt wieder ---
  await daw.reload();
  expect(await page.evaluate(() => window.fastdaw.project.name)).toBe('Song A');
  expect(level(await daw.bounceToDisk(), 0.5, 3.5).rmsDb).toBeCloseTo(aDb, 2);

  // --- B öffnen, Backup speichern ---
  await openSession(daw, 'Song B');
  expect(level(await daw.bounceToDisk(), 0.5, 3.5).rmsDb).toBeCloseTo(bDb, 2);
  await daw.top('Session-Menü');
  const dl = page.waitForEvent('download');
  await page.locator('.panel [data-act=backup]').tap();
  const backup = await dl;
  expect(backup.suggestedFilename()).toMatch(/\.fastdaw$/);
  const backupData = await readFile(await backup.path());

  // --- B löschen (ist offen): danach ist eine andere Session offen, A klingt unverändert ---
  const win = await openBrowser(daw);
  await win.locator('.sb-row.current').tap();
  await win.locator('[data-act=delete]').tap();
  await page.getByRole('alertdialog').locator('[data-ok]').tap();
  await expect(win.locator('.c-name', { hasText: /^Song B$/ })).toHaveCount(0);
  await win.getByRole('button', { name: 'Schließen' }).tap();
  expect(await page.evaluate(() => window.fastdaw.project.name)).toBe('Song A');
  await daw.reload();
  const missing = await page.evaluate(() =>
    window.fastdaw.project.tracks.flatMap((t) => t.clips).filter((c) => !window.fastdaw.engine.buffers.has(c.bufferId)).length,
  );
  expect(missing).toBe(0);
  expect(level(await daw.bounceToDisk(), 0.5, 3.5).rmsDb).toBeCloseTo(aDb, 2);

  // --- Backup laden: B kommt als neue Session zurück, mit Keys und Klang ---
  await daw.top('Session-Menü');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.panel [data-act=restore]').tap();
  await (await chooser).setFiles({ name: backup.suggestedFilename(), mimeType: 'application/octet-stream', buffer: backupData });
  await expect.poll(() => page.evaluate(() => window.fastdaw.project.name)).toMatch(/Song B/);
  await daw.ready();
  expect((await daw.tracks()).filter((t) => t.clips.length)).toHaveLength(2);
  expect(level(await daw.bounceToDisk(), 0.5, 3.5).rmsDb).toBeCloseTo(bDb, 2);
});
