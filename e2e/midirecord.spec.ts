// Noten aufnehmen: Instrument-Spur scharf schalten, mit der Klaviatur der Piano Roll und einem
// (simulierten) MIDI-Keyboard spielen, Loop-Overdub in denselben Clip.
import { test, expect } from './fixtures';

const notes = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const t = window.fastdaw.project.tracks.find((x) => x.instrument)!;
    return t.clips.map((c) => ({ start: c.start, duration: c.duration, notes: c.midi!.notes.map((n) => ({ ...n })) }));
  });

test('Klaviatur und MIDI-Keyboard nehmen Noten auf, Loop = Overdub', async ({ daw, page }) => {
  await page.locator('.add-track:not(.hidden-tracks)').tap();
  await daw.menuPick(/Instrument-Spur/);
  await expect.poll(async () => (await notes(page)).length).toBe(1);
  // R schaltet auch Instrument-Spuren scharf (ohne Mikrofon)
  const head = page.locator('.track-head', { hasText: 'Synth' }).first();
  await head.locator('.mini.rec').tap();
  await expect(head.locator('.mini.rec')).toHaveClass(/on/);
  expect(await page.evaluate(() => window.fastdaw.engine.micOpen)).toBe(false);

  await page.locator('.clip-tools [data-act=notes]').tap();
  await expect(page.locator('.piano-roll')).toBeVisible();
  // LOOP = Clip im Loop (1 Takt), dann REC in der Piano Roll
  await page.locator('.pr-loop').tap();
  await page.locator('.pr-rec').tap();
  await expect(page.locator('.pr-rec')).toHaveClass(/on/);
  // Ein Takt Vorlauf, dann im ersten Durchlauf eine Taste der Klaviatur halten
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.position()), { timeout: 5000 }).toBeGreaterThan(0.3);
  const k = (await page.locator('.pr-keys').boundingBox())!;
  const finger = await daw.press({ x: k.x + k.width * 0.3, y: k.y + k.height * 0.5 });
  await page.waitForTimeout(400);
  await finger.release();
  // Gespielte Note erscheint schon während der Aufnahme (rot) und landet nach dem Durchlauf im Clip
  await expect.poll(async () => (await notes(page))[0].notes.length, { timeout: 5000 }).toBe(1);
  // Zweiter Durchlauf: MIDI-Keyboard (Nachrichten wie von Web MIDI)
  await page.evaluate(async () => {
    const a = window.fastdaw;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    while (a.engine.position() > 1) await sleep(10);
    while (a.engine.position() < 0.5) await sleep(10);
    a.midiIn.message(new Uint8Array([0x90, 72, 64]), performance.now());
    await sleep(250);
    a.midiIn.message(new Uint8Array([0x90, 72, 0]), performance.now());
  });
  await page.locator('.pr-rec').tap();
  await expect(page.locator('.pr-rec')).not.toHaveClass(/on/);
  const clips = await notes(page);
  expect(clips).toHaveLength(1);
  expect(clips[0].duration).toBeCloseTo(2, 3);
  expect(clips[0].notes).toHaveLength(2);
  const b = clips[0].notes.find((n) => n.p === 72)!;
  expect(b).toMatchObject({ v: 64 });
  // 250 ms bei 120 BPM = 480 Ticks (Toleranz für die Timer im Test)
  expect(b.d).toBeGreaterThan(300);
  expect(b.d).toBeLessThan(700);
  // bei 0.5 s = 960 Ticks angeschlagen
  expect(Math.abs(b.t - 960)).toBeLessThan(200);
  await expect(page.locator('.status')).toContainText('Aufgenommen: 2 Noten');
  // Undo nimmt die Aufnahme Durchlauf für Durchlauf zurück
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await notes(page))[0].notes.length).toBe(1);
});
