// Dateibrowser: Samples in die Bibliothek kopieren, vorhören, mit dem Finger auf Spuren ziehen
// (vorhandene Spur, neue Spur, Sampler einer Instrument-Spur), Hochformat-Layout.
import { test, expect } from './fixtures';
import { makeWav } from './wav';

const tracks = (page: import('@playwright/test').Page) =>
  page.evaluate(() =>
    window.fastdaw.project.tracks.map((t) => ({
      name: t.name,
      clips: t.clips.map((c) => ({ name: c.name, start: c.start, duration: c.duration })),
      sampler: t.instrument?.kind === 'sampler' ? t.instrument.sampler?.name : null,
    })),
  );

async function fillLibrary(daw: import('./fixtures').Daw): Promise<void> {
  const { page } = daw;
  await page.locator('.rc-files').tap();
  await expect(page.locator('.files')).toBeVisible();
  await page.locator('.files-row.place.library').tap();
  await expect(page.locator('.files-empty')).toContainText('Noch leer');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.files-act', { hasText: '+ DATEIEN' }).tap();
  await (
    await chooser
  ).setFiles([
    { name: 'Kick 01.wav', mimeType: 'audio/wav', buffer: makeWav({ seconds: 0.5, freq: 60, amp: 0.8 }) },
    { name: 'Snare 10.wav', mimeType: 'audio/wav', buffer: makeWav({ seconds: 1, freq: 200, amp: 0.6 }) },
    { name: 'Snare 2.wav', mimeType: 'audio/wav', buffer: makeWav({ seconds: 0.25, freq: 220, amp: 0.6 }) },
    { name: 'liesmich.txt', mimeType: 'text/plain', buffer: Buffer.from('kein Audio') },
  ]);
  // Natürlich sortiert, Textdatei weggelassen
  await expect(page.locator('.files-row.file .fr-name')).toHaveText(['Kick 01.wav', 'Snare 2.wav', 'Snare 10.wav']);
}

test('Sample aus der Bibliothek auf eine Spur ziehen', async ({ daw, page }) => {
  await fillLibrary(daw);
  // Antippen: ausgewählt, Dauer gelesen, Wellenform da
  await page.locator('.files-row.file', { hasText: 'Snare 10' }).tap();
  await expect(page.locator('.files-row.sel small')).toHaveText('1,00 s');
  await expect(page.locator('.files-info')).toContainText('MONO');

  // Suche filtert den Ordner
  await page.locator('.files-search').fill('kick');
  await expect(page.locator('.files-row.file')).toHaveCount(1);
  await page.locator('.files-search').fill('');

  // Am Griff auf Spur 2 ziehen, ohne Grid landet der Clip an der Fingerposition
  const names = (await tracks(page)).map((t) => t.name);
  const grip = await daw.center(page.locator('.files-row', { hasText: 'Snare 10' }).locator('.files-grip'));
  const to = await daw.at(names[1], 2);
  await daw.drag(grip, to, { steps: 10 });
  await expect.poll(async () => (await tracks(page))[1].clips.length).toBe(1);
  const c = (await tracks(page))[1].clips[0];
  expect(c.name).toBe('Snare 10');
  expect(c.start).toBeCloseTo(2, 1);
  expect(c.duration).toBeCloseTo(1, 2);
  await expect(page.locator('.drop-box')).toHaveCount(0);
  await expect(page.locator('.files-ghost')).toHaveCount(0);

  // Langes Drücken auf die Zeile hebt die Datei auf; unter die letzte Spur = neue Spur
  const n = (await tracks(page)).length;
  const row = await daw.center(page.locator('.files-row', { hasText: 'Kick 01' }).locator('.fr-name'));
  const sc = (await page.locator('.edit-scroller').boundingBox())!;
  const lift = await daw.press(row);
  await page.waitForTimeout(600);
  // Am unteren Rand halten: die Spuren scrollen, bis unten Platz für eine neue Spur ist
  await lift.move(sc.x + 300, sc.y + sc.height - 6);
  await page.waitForTimeout(1500);
  const add = await daw.center(page.locator('.add-track:not(.hidden-tracks)'));
  await lift.move(add.x + 250, add.y);
  await expect(page.locator('.drop-box.new-track')).toBeVisible();
  await lift.release();
  await expect.poll(async () => (await tracks(page)).length).toBe(n + 1);
  expect((await tracks(page))[n].clips.map((x) => x.name)).toEqual(['Kick 01']);

  // Undo nimmt den Import als einen Schritt zurück
  await page.evaluate(() => window.fastdaw.undo());
  await expect.poll(async () => (await tracks(page)).length).toBe(n);
  expect(daw.errors).toEqual([]);
});

test('Sample auf eine Instrument-Spur lädt den Sampler', async ({ daw, page }) => {
  await fillLibrary(daw);
  await page.locator('.add-track:not(.hidden-tracks)').tap();
  await daw.menuPick(/Instrument-Spur/);
  const inst = (await tracks(page)).length - 1;
  const name = (await tracks(page))[inst].name;
  const grip = await daw.center(page.locator('.files-row', { hasText: 'Snare 2' }).locator('.files-grip'));
  const to = await daw.at(name, 1);
  const s = await daw.press(grip);
  await s.move(grip.x + 40, grip.y);
  await s.move(to.x, to.y);
  await expect(page.locator('.drop-box.sampler')).toBeVisible();
  await s.release();
  await expect.poll(async () => (await tracks(page))[inst].sampler).toBe('Snare 2');
  expect(daw.errors).toEqual([]);
});

test('Hochformat: Browser unten, Spuren darüber; bleibt nach Neustart offen', async ({ daw, page }) => {
  await page.setViewportSize({ width: 411, height: 891 });
  await page.locator('.rc-files').tap();
  const files = await page.locator('.files').boundingBox();
  const edit = await page.locator('.edit-window').boundingBox();
  expect(files!.width).toBeGreaterThan(400);
  expect(edit!.y + edit!.height).toBeLessThanOrEqual(files!.y + 1);
  await page.screenshot({ path: 'test-results/files-portrait.png' });
  await daw.reload();
  await expect(page.locator('.files')).toBeVisible();
  await expect(page.locator('.rc-files')).toHaveClass(/on/);
  await page.locator('.files-close').tap();
  await expect(page.locator('.files')).toBeHidden();
  expect(daw.errors).toEqual([]);
});

test('SYNC: Loop im Session-Tempo, Vorhören endet mit dem Playback', async ({ daw, page }) => {
  await page.evaluate(() => window.fastdaw.setBpm(100));
  await page.locator('.rc-files').tap();
  await page.locator('.files-row.place.library').tap();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.files-act', { hasText: '+ DATEIEN' }).tap();
  await (await chooser).setFiles([
    { name: 'Beat 120 BPM.wav', mimeType: 'audio/wav', buffer: makeWav({ seconds: 4, freq: 0, amp: 0.6, pulseBpm: 120 }) },
    { name: 'Kick 01.wav', mimeType: 'audio/wav', buffer: makeWav({ seconds: 0.5, freq: 60, amp: 0.8 }) },
  ]);
  await expect(page.locator('.files-sync')).toHaveClass(/on/);

  // Playback läuft, Loop antippen: wird auf 100 BPM gedehnt und spielt im Takt mit
  await page.evaluate(async () => {
    const a = window.fastdaw;
    await a.engine.resume();
    a.togglePlay();
  });
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.playing)).toBe(true);
  await page.locator('.files-row.file', { hasText: 'Beat 120' }).tap();
  await expect(page.locator('.files-tempo')).toHaveText('LOOP 120 → 100 BPM');
  await expect(page.locator('.files-play')).toHaveClass(/on/);

  // One-Shot: kein Tempo-Hinweis
  await page.locator('.files-row.file', { hasText: 'Kick 01' }).tap();
  await expect(page.locator('.files-tempo')).toBeHidden();
  await page.locator('.files-row.file', { hasText: 'Beat 120' }).tap();
  await expect(page.locator('.files-play')).toHaveClass(/on/);

  // Stopp des Playbacks beendet das Vorhören im Takt
  await page.evaluate(() => window.fastdaw.stop());
  await expect(page.locator('.files-play')).not.toHaveClass(/on/);

  // SYNC aus: Info ohne Loop-Tempo
  await page.locator('.files-sync').tap();
  await expect(page.locator('.files-sync')).not.toHaveClass(/on/);
  await expect(page.locator('.files-tempo')).toBeHidden();
  expect(daw.errors).toEqual([]);
});
