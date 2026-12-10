// Narrow Mix am Handy: die VU-Skala muss die Breite des Mini-VUs nutzen, statt als kleiner
// Bogen unten in der Mitte zu kleben (Android 891×411, Screenshot von Daniel).
import { test, expect } from './fixtures';

/** Waagerechte Ausdehnung der dunklen Skalenstriche (Anteil der Breite) und ihre oberste Zeile */
async function scaleSpan(page: import('@playwright/test').Page, n: number): Promise<{ span: number; top: number }> {
  return page.evaluate((n) => {
    const c = document.querySelectorAll<HTMLCanvasElement>('.console-strips > .strip .vu canvas')[n];
    const g = c.getContext('2d')!;
    const { data, width, height } = g.getImageData(0, 0, c.width, c.height);
    let lo = width, hi = -1, top = height;
    // Nur der Bereich über der Lagerabdeckung; Zeiger (unten links) zählt nicht
    for (let y = 0; y < height * 0.6; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const dark = data[i] + data[i + 1] + data[i + 2] < 200;
        const red = data[i] > 150 && data[i + 1] < 80;
        if (dark || red) {
          lo = Math.min(lo, x);
          hi = Math.max(hi, x);
          top = Math.min(top, y);
        }
      }
    }
    return { span: (hi - lo) / width, top: top / height };
  }, n);
}

for (const size of [{ width: 891, height: 411 }, { width: 780, height: 360 }]) {
  test(`Narrow-VU nutzt die Breite (${size.width}×${size.height})`, async ({ daw, page }) => {
    await page.setViewportSize(size);
    await page.evaluate(() => {
      window.fastdaw.addTrack(true);
      window.fastdaw.changed(true);
    });
    await daw.view('mix');
    await page.locator('.console-cheek').getByRole('button', { name: 'Schmale Kanalzüge' }).tap();
    await expect(page.locator('.mix-window')).toHaveClass(/mv-narrow/);
    await page.waitForTimeout(300);
    const s = await scaleSpan(page, 0);
    expect(s.span).toBeGreaterThan(0.6);
    expect(s.top).toBeLessThan(0.45);
  });
}
