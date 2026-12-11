// Piano Roll: Instrument-Spur anlegen, Noten mit dem Finger setzen, Velocity wischen, Werkzeuge,
// Undo, Tempowechsel und Export (die Noten klingen im WAV).
import { test, expect } from './fixtures';
import { level } from './wav';

const roll = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const t = window.fastdaw.project.tracks.find((x) => x.instrument)!;
    const c = t.clips[0];
    return { track: t.name, start: c.start, duration: c.duration, notes: c.midi!.notes.map((n) => ({ ...n })), buffer: window.fastdaw.engine.buffers.has(c.bufferId) };
  });

/** Taste in der Leiste der Piano Roll antippen, bis ihr Menü offen ist (Chrome verwirft ein Tippen kurz nach einer Wischgeste) */
async function openMenu(page: import('@playwright/test').Page, sel: string): Promise<void> {
  await expect(async () => {
    if (!(await page.locator('.popup-menu').isVisible())) await page.locator(sel).tap();
    await expect(page.locator('.popup-menu')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
}

test('Noten setzen, bearbeiten und hören', async ({ daw, page }) => {
  // Neue Instrument-Spur über "+ Neue Spur": bekommt gleich einen leeren MIDI-Clip am Cursor
  await page.locator('.add-track:not(.hidden-tracks)').tap();
  await daw.menuPick(/Instrument-Spur/);
  await expect.poll(async () => (await roll(page)).duration).toBeCloseTo(2, 3);
  // NOTEN am gewählten Clip öffnet die Piano Roll
  await page.locator('.clip-tools [data-act=notes]').tap();
  await expect(page.locator('.piano-roll')).toBeVisible();
  // Beim Öffnen ist der Live-Synth der Spur schon geladen (erster Anschlag klingt sofort)
  await expect.poll(() => page.evaluate(() => (window.fastdaw.live as unknown as { slots: Map<string, unknown> }).slots.size)).toBe(1);

  const g = (await page.locator('.pr-grid').boundingBox())!;
  const at = (fx: number, fy: number) => ({ x: g.x + g.width * fx, y: g.y + g.height * fy });
  for (const [fx, fy] of [
    [0.05, 0.5],
    [0.3, 0.45],
    [0.55, 0.4],
    [0.8, 0.45],
  ]) {
    const p = at(fx, fy);
    await page.touchscreen.tap(p.x, p.y);
    await page.waitForTimeout(120);
  }
  let r = await roll(page);
  expect(r.notes).toHaveLength(4);
  // Raster 1/16 = 240 Ticks: Anfänge liegen auf dem Raster, Länge = zuletzt benutzte (1/16)
  for (const n of r.notes) {
    expect(n.t % 240).toBe(0);
    expect(n.d).toBe(240);
  }
  await expect.poll(async () => (await roll(page)).buffer).toBe(true);

  // Doppeltipp auf die zweite Note löscht sie
  const second = at(0.3, 0.45);
  await page.touchscreen.tap(second.x + 3, second.y);
  await page.waitForTimeout(120);
  await page.touchscreen.tap(second.x + 3, second.y);
  await expect.poll(async () => (await roll(page)).notes.length).toBe(3);

  // Undo holt sie zurück (Strg+Z geht auch in der Piano Roll)
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await roll(page)).notes.length).toBe(4);

  // Velocity: von links unten nach rechts oben über die Spur wischen
  const v = (await page.locator('.pr-vel').boundingBox())!;
  await daw.drag({ x: v.x + 2, y: v.y + v.height - 6 }, { x: v.x + v.width - 4, y: v.y + 6 }, { steps: 30 });
  r = await roll(page);
  const vels = r.notes.map((n) => n.v);
  expect(vels[0]).toBeLessThan(vels[3]);
  expect(vels[1]).toBeLessThan(vels[2]);
  expect(vels[3]).toBeGreaterThan(90);

  // Werkzeug: alles wählen und eine Oktave hoch
  await openMenu(page, '.pr-menu');
  await daw.menuPick(/\+1 Oktave/);
  const up = await roll(page);
  expect(up.notes.map((n) => n.p)).toEqual(r.notes.map((n) => n.p + 12));

  // Akkord-Stempel Dur: ein Tipp setzt drei Noten
  await openMenu(page, '.pr-chord');
  await daw.menuPick(/^Dur$/);
  const c = at(0.4, 0.75);
  await page.touchscreen.tap(c.x, c.y);
  await expect.poll(async () => (await roll(page)).notes.length).toBe(7);
  await page.screenshot({ path: 'test-results/pianoroll.png' });

  // Schließen, Tempo halbieren: Der Clip bleibt einen Takt lang (jetzt 4 s), die Noten bleiben in Ticks
  await page.locator('.pr-close').tap();
  await expect(page.locator('.piano-roll')).toBeHidden();
  const before = await roll(page);
  expect(before.duration).toBeCloseTo(2, 3);
  expect(await page.evaluate(() => window.fastdaw.setBpm(60))).toBe(true);
  const slow = await roll(page);
  expect(slow.duration).toBeCloseTo(4, 3);
  expect(slow.notes).toEqual(before.notes);

  // Export: die Noten sind im WAV zu hören
  const wav = await daw.bounceToDisk();
  expect(level(wav, 0, 0.25).peak).toBeGreaterThan(0.02);
  expect(level(wav, 0, wav.duration).invalid).toBe(0);
});

test('Doppeltipp auf eine leere Instrument-Spur legt einen MIDI-Clip an und öffnet ihn', async ({ daw, page }) => {
  await page.evaluate(() => {
    const a = window.fastdaw;
    const t = a.addInstrumentTrack('PLUCK')!;
    a.project.tracks = [t];
    a.changed(true);
  });
  void daw;
  const lane = (await page.locator('.track-row .lane').first().boundingBox())!;
  const x = lane.x + 200, y = lane.y + lane.height / 2;
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(150);
  await page.touchscreen.tap(x, y);
  await expect(page.locator('.piano-roll')).toBeVisible();
  const clips = await page.evaluate(() => window.fastdaw.project.tracks[0].clips.map((c) => ({ start: c.start, midi: !!c.midi })));
  expect(clips).toHaveLength(1);
  expect(clips[0].midi).toBe(true);
  // Am Takt ausgerichtet (120 BPM: 2 s je Takt)
  expect(clips[0].start % 2).toBeCloseTo(0, 6);
});
