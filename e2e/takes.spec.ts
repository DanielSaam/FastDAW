// Loop-Aufnahme mit Takes und Comping: Loop-Bereich mehrfach einsingen, jeder Durchlauf wird ein
// Take unter der Spur; der Comp entsteht per Antippen und Wischen in den Take-Spuren.
import { test, expect } from './fixtures';

/** Spur-Clips und Takes mit der Zuordnung, aus welchem Take ein Comp-Clip stammt */
async function comp(page: import('@playwright/test').Page, trackName: string) {
  return page.evaluate((name) => {
    const t = window.fastdaw.project.tracks.find((x) => x.name === name)!;
    const from = (c: { bufferId: string; offset: number; start: number }) =>
      t.takes.find((k) => k.bufferId === c.bufferId && Math.abs(c.offset - c.start - (k.offset - k.start)) < 1e-4)?.n ?? null;
    return {
      takes: t.takes.map((k) => ({ n: k.n, start: k.start, duration: k.duration })),
      clips: [...t.clips].sort((a, b) => a.start - b.start).map((c) => ({ take: from(c), start: c.start, end: c.start + c.duration, fadeIn: c.fadeIn, fadeOut: c.fadeOut })),
    };
  }, trackName);
}

test('Loop-Aufnahme: jeder Durchlauf ein Take, Comp per Antippen und Wischen', async ({ daw, page }) => {
  const name = (await daw.tracks())[0].name;
  // Loop über Takt 2 (2–4 s bei 120 BPM), Loop Playback an
  await page.evaluate(() => window.fastdaw.setLoop({ start: 2, end: 4 }, true));
  await page.locator('.ruler-corner [data-act=loop]').tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.project.loopOn)).toBe(true);

  await daw.head(name).locator('[data-act=rec]').tap();
  await daw.top('Aufnahme');
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.recording)).toBe(true);
  // Ein Takt Vorlauf, dann drei volle Durchläufe; im vierten nach 0,3 s stoppen (zu kurz für einen Take)
  await page.waitForFunction(() => window.fastdaw.status.includes('Take 4'), null, { timeout: 15_000 });
  await page.waitForTimeout(300);
  await daw.top('Stop');
  await expect.poll(async () => (await comp(page, name)).takes.length, { timeout: 15_000 }).toBe(3);

  let c = await comp(page, name);
  expect(c.takes.map((k) => k.n)).toEqual([1, 2, 3]);
  for (const k of c.takes) {
    expect(k.start).toBeCloseTo(2, 2);
    expect(k.duration).toBeCloseTo(2, 2);
  }
  // Der letzte vollständige Take liegt im Comp
  expect(c.clips).toHaveLength(1);
  expect(c.clips[0]).toMatchObject({ take: 3 });
  expect(c.clips[0].start).toBeCloseTo(2, 2);
  expect(c.clips[0].end).toBeCloseTo(4, 2);
  // Die drei Takes enthalten das Fake-Mikrofon-Signal
  const peaks = await page.evaluate((n) => {
    const t = window.fastdaw.project.tracks.find((x) => x.name === n)!;
    return t.takes.map((k) => {
      const buf = window.fastdaw.engine.buffers.get(k.bufferId)!;
      const d = buf.getChannelData(0).subarray(Math.floor(k.offset * buf.sampleRate), Math.floor((k.offset + k.duration) * buf.sampleRate));
      let p = 0;
      for (const v of d) p = Math.max(p, Math.abs(v));
      return p;
    });
  }, name);
  expect(peaks.every((p) => p > 0.01)).toBe(true);

  // Take-Spuren sind aufgeklappt, T3 leuchtet
  const rows = page.locator('.take-block .take-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2).locator('.tk-num')).toHaveClass(/on/);
  await expect(rows.nth(0).locator('.tk-num')).not.toHaveClass(/on|part/);

  const px = await page.evaluate(() => window.fastdaw.ui.pxPerSec);
  const laneAt = async (i: number, t: number) => {
    const b = (await rows.nth(i).locator('.take-lane').boundingBox())!;
    const sl = await page.evaluate(() => document.querySelector('.edit-scroller')!.scrollLeft);
    return { x: b.x + t * px - sl, y: b.y + b.height / 2 };
  };

  // --- Wischen über Take 1 von 2,5 bis 3 s: genau dieser Bereich kommt aus Take 1 ---
  const a = await laneAt(0, 2.5);
  const b = await laneAt(0, 3.0);
  await daw.drag(a, b);
  c = await comp(page, name);
  expect(c.clips.map((x) => x.take)).toEqual([3, 1, 3]);
  expect(c.clips[1].start).toBeCloseTo(2.5, 1);
  expect(c.clips[1].end).toBeCloseTo(3.0, 1);
  // Kurze Crossfades an den Schnitten
  expect(c.clips[0].fadeOut).toBeGreaterThan(0);
  expect(c.clips[1].fadeIn).toBeGreaterThan(0);
  await expect(rows.nth(0).locator('.tk-num')).toHaveClass(/part/);
  await expect(rows.nth(0).locator('.comp-seg')).toHaveCount(1);

  // --- Antippen von Take 2 im mittleren Abschnitt tauscht genau diesen Abschnitt ---
  const mid = await laneAt(1, 2.75);
  await page.touchscreen.tap(mid.x, mid.y);
  await expect.poll(async () => (await comp(page, name)).clips.map((x) => x.take)).toEqual([3, 2, 3]);

  // --- Undo holt Take 1 zurück ---
  await daw.top('Rückgängig (Strg+Z)');
  await expect.poll(async () => (await comp(page, name)).clips.map((x) => x.take)).toEqual([3, 1, 3]);

  // --- Ganzen Take 3 per ▲ zurück: wieder ein einziger Clip ---
  await rows.nth(2).locator('[data-act=use]').tap();
  await expect.poll(async () => (await comp(page, name)).clips.length).toBe(1);
  c = await comp(page, name);
  expect(c.clips[0].take).toBe(3);
  expect(c.clips[0].fadeIn).toBeUndefined();

  // --- Take 1 löschen ---
  await rows.nth(0).locator('[data-act=del]').tap();
  await expect(rows).toHaveCount(2);

  // --- Nach dem Neuladen sind Takes und Audio noch da ---
  await daw.saved();
  await daw.reload();
  c = await comp(page, name);
  expect(c.takes.map((k) => k.n)).toEqual([2, 3]);
  const loaded = await page.evaluate((n) => {
    const t = window.fastdaw.project.tracks.find((x) => x.name === n)!;
    return t.takes.every((k) => window.fastdaw.engine.buffers.has(k.bufferId));
  }, name);
  expect(loaded).toBe(true);
  // Take-Spuren sind nach dem Laden zu; über das Spurmenü wieder aufklappen
  await expect(page.locator('.take-block')).toHaveCount(0);
  await daw.head(name).locator('[data-act=menu]').tap();
  await daw.menuPick(/Takes zeigen/);
  await expect(page.locator('.take-block .take-row')).toHaveCount(2);
});
