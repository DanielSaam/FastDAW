// Song 1: neue Session, Playback importieren, Gesang aufnehmen, schneiden, verschieben,
// Fades, duplizieren, Undo/Redo, Reload und Export.
import { test, expect } from './fixtures';
import { level } from './wav';

test('Aufnahme und Schnitt: vom leeren Projekt bis zum Export', async ({ daw, page }) => {
  // --- Neue Session über das Menü ---
  await daw.top('Session-Menü');
  await page.locator('.panel [data-act=new]').tap();
  await page.locator('.rename-input').fill('E2E Song');
  await page.locator('.rename-box button[type=submit]').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.project.name)).toBe('E2E Song');
  const fresh = await daw.tracks();
  expect(fresh.every((t) => t.clips.length === 0)).toBe(true);

  // --- Playback importieren: Drums (Impulse) auf Spur 1 ---
  await daw.importAudio([{ name: 'drums.wav', tone: { seconds: 8, freq: 0, amp: 0.6, pulseBpm: 120 } }]);
  const drums = (await daw.tracks())[0];
  expect(drums.clips).toHaveLength(1);
  expect(drums.clips[0]).toMatchObject({ name: 'drums', start: 0 });
  expect(drums.clips[0].duration).toBeCloseTo(8, 2);
  await expect(page.locator(`.clip[data-clip="${drums.clips[0].id}"]`)).toBeVisible();

  // --- Aufnahme auf Spur 2 ab Takt 2 (2 s bei 120 BPM) ---
  const t2 = (await daw.tracks())[1].name;
  await daw.cursorTo(t2, 2);
  await daw.head(t2).locator('[data-act=rec]').tap();
  await expect(daw.head(t2).locator('[data-act=rec]')).toHaveClass(/on/);
  await daw.top('Aufnahme');
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.recording)).toBe(true);
  await page.waitForTimeout(2500);
  await daw.top('Stop');
  await expect.poll(async () => (await daw.track(t2)).clips.length, { timeout: 15_000 }).toBe(1);
  const take = (await daw.track(t2)).clips[0];
  expect(take.start).toBeCloseTo(2, 1);
  expect(take.duration).toBeGreaterThan(1.5);
  expect(take.duration).toBeLessThan(4);
  // Die Aufnahme enthält das Fake-Mikrofon-Signal (Piepser), keine Stille
  const takePeak = await page.evaluate((id) => {
    const c = window.fastdaw.project.tracks.flatMap((t) => t.clips).find((x) => x.id === id)!;
    const d = window.fastdaw.engine.buffers.get(c.bufferId)!.getChannelData(0);
    let p = 0;
    for (const v of d) p = Math.max(p, Math.abs(v));
    return p;
  }, take.id);
  expect(takePeak).toBeGreaterThan(0.01);
  await daw.head(t2).locator('[data-act=rec]').tap();


  // --- Drums am Takt 3 (4 s) trennen ---
  await daw.cursorTo(drums.name, 4);
  await daw.top('Clip am Cursor trennen');
  await expect.poll(async () => (await daw.track(drums.name)).clips.length).toBe(2);
  let dc = (await daw.track(drums.name)).clips;
  expect(dc[0]).toMatchObject({ start: 0, offset: 0 });
  expect(dc[0].duration).toBeCloseTo(4, 2);
  expect(dc[1].start).toBeCloseTo(4, 2);
  expect(dc[1].offset).toBeCloseTo(4, 2);

  // --- Gesang im Grid-Modus mit dem Grabber verschieben: rastet auf 1/16 ein ---
  await daw.top('Grabber: Clips verschieben');
  await daw.top('Grid/Slip: am Raster einrasten');
  await expect.poll(() => page.evaluate(() => window.fastdaw.ui.grid)).toBe(true);
  const from = await daw.at(t2, take.start + 0.5);
  // 1,04 s nach rechts: landet auf dem nächsten 1/16 (0,125 s) bei Start 3,0
  const px = await page.evaluate(() => window.fastdaw.ui.pxPerSec);
  await daw.drag(from, { x: from.x + (3.04 - take.start) * px, y: from.y });
  let vocal = (await daw.track(t2)).clips[0];
  expect(vocal.start).toBeCloseTo(3, 3);
  expect(Math.round(vocal.start / 0.125) * 0.125).toBeCloseTo(vocal.start, 6);

  // --- Fade-In am Gesang ziehen ---
  const fadeIn = page.locator(`.clip[data-clip="${vocal.id}"] .fade-h.in`);
  await expect(fadeIn).toBeVisible();
  const fh = await daw.center(fadeIn);
  await daw.drag(fh, { x: fh.x + 0.5 * px, y: fh.y });
  vocal = (await daw.track(t2)).clips[0];
  expect(vocal.fadeIn).toBeGreaterThan(0.3);
  expect(vocal.fadeIn).toBeLessThan(0.7);

  // --- Clip-Gain: das Fake-Mikrofon piepst mit Vollaussteuerung, also 12 dB leiser ziehen ---
  const gain = page.locator(`.clip[data-clip="${vocal.id}"] .clip-gain`);
  const gh = await daw.center(gain);
  await daw.drag(gh, { x: gh.x, y: gh.y + 60 }, { steps: 20 });
  vocal = (await daw.track(t2)).clips[0];
  expect(vocal.gainDb).toBeCloseTo(-12, 0);
  await expect(gain).toHaveText(/-12/);

  // --- Zweite Drum-Hälfte wählen und duplizieren (DUP) ---
  const second = page.locator(`.clip[data-clip="${dc[1].id}"]`);
  await second.tap({ position: { x: 20, y: 40 } });
  await expect(second).toHaveClass(/selected/);
  await page.locator('.clip-tools [data-act=dup]').tap();
  await expect.poll(async () => (await daw.track(drums.name)).clips.length).toBe(3);
  dc = (await daw.track(drums.name)).clips;
  expect(dc[2].start).toBeCloseTo(8, 2);
  expect(dc[2].offset).toBeCloseTo(4, 2);

  // --- Erste Drum-Hälfte löschen, dann Undo/Redo über die Tasten ---
  const beforeDelete = await daw.projectJson();
  await page.locator(`.clip[data-clip="${dc[0].id}"]`).tap({ position: { x: 20, y: 40 } });
  await daw.top('Gewählten Clip löschen');
  await expect.poll(async () => (await daw.track(drums.name)).clips.length).toBe(2);
  const afterDelete = await daw.projectJson();
  await daw.top('Rückgängig (Strg+Z)');
  await expect.poll(() => daw.projectJson()).toBe(beforeDelete);
  await daw.top('Wiederholen (Strg+Umschalt+Z)');
  await expect.poll(() => daw.projectJson()).toBe(afterDelete);
  await daw.top('Rückgängig (Strg+Z)');
  await expect.poll(() => daw.projectJson()).toBe(beforeDelete);

  // Mehrere Schritte zurück bis vor das Duplizieren und wieder vor
  await daw.top('Rückgängig (Strg+Z)');
  await expect.poll(async () => (await daw.track(drums.name)).clips.length).toBe(2);
  await daw.top('Wiederholen (Strg+Umschalt+Z)');
  await expect.poll(() => daw.projectJson()).toBe(beforeDelete);

  // --- Reload: alles kommt aus IndexedDB zurück, auch die Audiodaten ---
  await daw.saved();
  const before = await daw.tracks();
  await daw.reload();
  expect(await daw.tracks()).toEqual(before);
  expect(await page.evaluate(() => window.fastdaw.project.name)).toBe('E2E Song');
  const missing = await page.evaluate(() =>
    window.fastdaw.project.tracks.flatMap((t) => t.clips).filter((c) => !window.fastdaw.engine.buffers.has(c.bufferId)).length,
  );
  expect(missing).toBe(0);
  await expect(page.locator('.clip')).toHaveCount(4);

  // --- Bounce to Disk und Audio prüfen ---
  const wav = await daw.bounceToDisk();
  expect(wav.filename).toMatch(/\.wav$/);
  expect(wav.channels).toHaveLength(2);
  // Song endet mit dem duplizierten Drum-Clip bei 12 s (plus evtl. Effekt-Ausklang)
  expect(wav.duration).toBeGreaterThan(11.9);
  expect(wav.duration).toBeLessThan(16);
  const all = level(wav);
  expect(all.invalid).toBe(0);
  expect(all.clipped).toBe(0);
  expect(all.peakDb).toBeLessThan(-0.1);
  // Drums laufen 0–12 s, Gesang 3–5,5 s
  expect(level(wav, 0.2, 3.8).rmsDb).toBeGreaterThan(-35);
  expect(level(wav, 8.2, 11.8).rmsDb).toBeGreaterThan(-35);
  // Gesang (Piepser, -12 dB) liegt im Mix über den Drums
  expect(level(wav, 3.6, 5.4).rmsDb).toBeGreaterThan(level(wav, 0.2, 2.8).rmsDb);
  // Nach dem Song: Stille
  if (wav.duration > 12.3) expect(level(wav, 12.3).peakDb).toBeLessThan(-60);
});
