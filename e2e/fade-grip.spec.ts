// Fade-Griffe am Handy: der Fade-Out-Griff sitzt am rechten Clip-Rand, wo der Daumen meist etwas
// daneben landet. Er muss auch knapp außerhalb des Clips greifen und darf nicht mit DUP kollidieren.
import { test, expect } from './fixtures';

test('Fade-Out: Griff greift auch knapp neben dem Clip-Rand, DUP bleibt aus dem Weg', async ({ daw, page }) => {
  await daw.importAudio([{ name: 'loop.wav', tone: { seconds: 4, freq: 330, amp: 0.3 } }]);
  const [t] = await daw.tracks();
  const clip = page.locator(`.clip[data-clip="${t.clips[0].id}"]`);
  await clip.tap({ position: { x: 30, y: 40 } });
  await expect(clip).toHaveClass(/selected/);
  const out = clip.locator('.fade-h.out');
  await expect(out).toBeVisible();
  const h = await daw.center(out);
  const cb = (await clip.boundingBox())!;
  const tools = (await page.locator('.clip-tools').boundingBox())!;
  // DUP/×N liegt unten neben dem Clip, nicht auf Höhe des Fade-Out-Griffs
  expect(tools.y).toBeGreaterThan(h.y + 10);

  // Daumen landet 9 px rechts neben dem Clip und etwas tiefer als der Griff
  const px = await page.evaluate(() => window.fastdaw.ui.pxPerSec);
  const start = { x: cb.x + cb.width + 9, y: h.y + 6 };
  await daw.drag(start, { x: start.x - 1 * px, y: start.y });
  const c = (await daw.track(t.name)).clips;
  expect(c).toHaveLength(1);
  expect(c[0].start).toBe(t.clips[0].start);
  expect(c[0].fadeOut).toBeGreaterThan(0.7);
  expect(c[0].fadeOut).toBeLessThan(1.3);

  // Fade-In: Daumen schräg unter dem Griff (der Clip beginnt direkt am Spurkopf)
  const inH = await daw.center(clip.locator('.fade-h.in'));
  const s2 = { x: inH.x + 12, y: inH.y + 13 };
  await daw.drag(s2, { x: s2.x + 0.5 * px, y: s2.y });
  const c2 = (await daw.track(t.name)).clips[0];
  expect(c2.fadeIn).toBeGreaterThan(0.3);
  expect(c2.start).toBe(t.clips[0].start);
});

// Loops per DUP Stoß an Stoß: kein Material für einen Crossfade. Früher machte der Griff dann
// einen Crossfade der Länge 0 (also nichts), jetzt einen normalen Fade im Clip.
test('Fade-Griffe an Clips Stoß an Stoß ohne Überhang ergeben normale Fades', async ({ daw, page }) => {
  await daw.importAudio([{ name: 'loop.wav', tone: { seconds: 2, freq: 330, amp: 0.3 } }]);
  const [t] = await daw.tracks();
  const first = page.locator(`.clip[data-clip="${t.clips[0].id}"]`);
  await first.tap({ position: { x: 30, y: 40 } });
  await page.locator('.clip-tools [data-act=dup]').tap();
  await expect.poll(async () => (await daw.track(t.name)).clips.length).toBe(2);
  const px = await page.evaluate(() => window.fastdaw.ui.pxPerSec);

  // Fade-Out am ersten Clip (rechts stößt die Kopie an)
  await first.tap({ position: { x: 30, y: 40 } });
  const out = await daw.center(first.locator('.fade-h.out'));
  await daw.drag(out, { x: out.x - 0.5 * px, y: out.y });
  const clips = (await daw.track(t.name)).clips.sort((x, y) => x.start - y.start);
  const a = clips[0];
  let b = clips[1];
  expect(a.fadeOut).toBeGreaterThan(0.3);
  expect(a.duration).toBeCloseTo(2, 3);
  expect(b.start).toBeCloseTo(2, 3);

  // Fade-In an der Kopie (links stößt der erste Clip an)
  const second = page.locator(`.clip[data-clip="${b.id}"]`);
  await second.tap({ position: { x: 60, y: 22 } });
  const inn = await daw.center(second.locator('.fade-h.in'));
  await daw.drag(inn, { x: inn.x + 0.5 * px, y: inn.y });
  b = (await daw.track(t.name)).clips.sort((x, y) => x.start - y.start)[1];
  expect(b.fadeIn).toBeGreaterThan(0.3);
  expect(b.start).toBeCloseTo(2, 3);
});
