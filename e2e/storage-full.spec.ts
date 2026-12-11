// Speicher voll: IndexedDB nimmt keine Aufnahmen mehr. Der Clip bleibt spielbar, die App warnt,
// und sobald wieder Platz ist, holt das nächste Speichern die Aufnahme nach (übersteht Neuladen).
import { test, expect } from './fixtures';

test('Speicher voll: Import bleibt, Warnung, Nachspeichern sobald wieder Platz ist', async ({ daw, page }) => {
  // Jedes Schreiben in den Audio-Speicher scheitert wie bei vollem Handy-Speicher
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const w = window as unknown as { __full: boolean; __put: typeof put };
    w.__full = true;
    w.__put = put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      if (w.__full && this.name === 'audio') throw new DOMException('Speicher voll', 'QuotaExceededError');
      return put.apply(this, args);
    };
  });
  await daw.importAudio([{ name: 'tone.wav', tone: { seconds: 2, freq: 440, amp: 0.3 } }]);
  await expect.poll(() => page.evaluate(() => window.fastdaw.status)).toContain('Speichern fehlgeschlagen');
  const clip = (await daw.track('Audio 1')).clips[0];
  expect(clip.duration).toBeCloseTo(2, 1);

  // Wieder Platz: das nächste Speichern holt die Aufnahme nach
  await page.evaluate(() => ((window as unknown as { __full: boolean }).__full = false));
  await daw.saved();
  await expect.poll(() => page.evaluate(() => window.fastdaw.status)).toContain('wieder sicher');

  await daw.reload();
  const after = await daw.track('Audio 1');
  expect(after.clips.map((c) => c.id)).toEqual([clip.id]);
  // Die Aufnahme ist wirklich da (nicht nur der Clip)
  expect(await page.evaluate((id) => window.fastdaw.engine.buffers.has(window.fastdaw.project.tracks[0].clips.find((c) => c.id === id)!.bufferId), clip.id)).toBe(true);
});
