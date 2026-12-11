// Großer Synth KOLOSS: neue Instrument-Spur spielt ihn, Clips werden stereo gerechnet, Preset-
// Browser und Seiten der Frontplatte, Hochformat (411 und 360 px breit) ohne abgeschnittene Tasten.
import { test, expect } from './fixtures';

const clipInfo = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const t = window.fastdaw.project.tracks.find((x) => x.instrument)!;
    const c = t.clips[0];
    const b = window.fastdaw.engine.buffers.get(c.bufferId);
    let peak = 0;
    if (b) for (let ch = 0; ch < b.numberOfChannels; ch++) for (const v of b.getChannelData(ch)) peak = Math.max(peak, Math.abs(v));
    return { kind: t.instrument!.kind, preset: t.instrument!.preset, stereo: !!t.stereo, channels: b?.numberOfChannels ?? 0, peak, len: b?.length ?? 0 };
  });

async function openSheet(page: import('@playwright/test').Page, daw: import('./fixtures').Daw): Promise<void> {
  await page.locator('.add-track:not(.hidden-tracks)').tap();
  await daw.menuPick(/Instrument-Spur/);
  // Ein Akkord in den neuen Clip
  await page.evaluate(() => {
    const a = window.fastdaw;
    const t = a.project.tracks.find((x) => x.instrument)!;
    t.clips[0].midi!.notes.push(...[60, 64, 67].map((p) => ({ p, t: 0, d: 960, v: 100 })));
    a.changed();
  });
  await page.locator('.clip-tools [data-act=notes]').tap();
  await expect(page.locator('.piano-roll')).toBeVisible();
  await page.locator('.pr-inst').tap();
  await expect(page.locator('.inst-panel.inst-koloss')).toBeVisible();
}

test('Neue Instrument-Spur spielt den KOLOSS, Clips klingen stereo, Presets wechseln', async ({ daw, page }) => {
  await daw.ready();
  await openSheet(page, daw);
  await expect.poll(async () => (await clipInfo(page)).peak).toBeGreaterThan(0.05);
  const a = await clipInfo(page);
  expect(a).toMatchObject({ kind: 'koloss', preset: 'STRAHL', stereo: true, channels: 2 });

  // Alle Seiten lassen sich öffnen
  for (const pg of ['OSZ', 'FILTER', 'HÜLLK.', 'LFO', 'MATRIX', 'STIMME', 'ARP', 'FX']) {
    await page.locator('.kl-tab', { hasText: pg }).tap();
    await expect(page.locator(`.kl-page[data-page="${pg}"]`)).toBeVisible();
  }
  // Preset-Browser: ein Pad laden, der Clip wird neu gerechnet (Hall: länger)
  await page.locator('.kl-tab-presets').tap();
  await page.locator('.kl-cat', { hasText: 'PAD' }).tap();
  await page.locator('.kl-item', { hasText: 'GLÄSERNE HALLE' }).tap();
  await expect(page.locator('.inst-preset b')).toHaveText('GLÄSERNE HALLE');
  await expect.poll(async () => (await clipInfo(page)).len).toBeGreaterThan(a.len * 1.5);
  // Weiterschalten mit ▶
  await page.locator('[data-act=next]').tap();
  await expect(page.locator('.inst-preset b')).not.toHaveText('GLÄSERNE HALLE');

  // Lämpchen schaltet Filter 2 um
  const f2 = () => page.evaluate(() => window.fastdaw.project.tracks.find((x) => x.instrument)!.instrument!.koloss!.f2.on);
  const before = await f2();
  await page.locator('.kl-tab', { hasText: 'FILTER' }).tap();
  await page.locator('.kl-sec', { hasText: 'FILTER 2' }).locator('.kl-led').tap();
  expect(await f2()).toBe(!before);

  // Taste auf der Klaviatur: Live-Synth im Worklet, ohne Fehler
  const key = page.locator('.inst-keys .ik-w').nth(3);
  await key.dispatchEvent('pointerdown', { pointerId: 7, bubbles: true });
  await page.waitForTimeout(300);
  await key.dispatchEvent('pointerup', { pointerId: 7, bubbles: true });

  // Zurück zum kleinen Synth und wieder KOLOSS: Klang bleibt erhalten
  await page.locator('[data-act=synth]').tap();
  await expect.poll(async () => (await clipInfo(page)).channels).toBe(1);
  await page.locator('[data-act=koloss]').tap();
  await expect.poll(async () => (await clipInfo(page)).channels).toBe(2);
  expect((await clipInfo(page)).kind).toBe('koloss');
});

for (const [w, h] of [
  [411, 891],
  [360, 780],
]) {
  test(`Hochformat ${w}×${h}: Frontplatte passt in die Breite`, async ({ daw, page }) => {
    await page.setViewportSize({ width: w, height: h });
    await daw.ready();
    await openSheet(page, daw);
    const fits = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('.inst-panel button, .inst-panel .rotary-body, .inst-lcd')]
          .filter((el) => el.offsetParent !== null)
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.left < -1 || r.right > innerWidth + 1;
          })
          .map((el) => `${el.className} ${el.textContent?.trim().slice(0, 20)}`),
      );
    for (const pg of ['OSZ', 'FILTER', 'HÜLLK.', 'LFO', 'MATRIX', 'STIMME', 'ARP', 'FX']) {
      await page.locator('.kl-tab', { hasText: pg }).tap();
      expect(await fits(), pg).toEqual([]);
    }
    await page.locator('.kl-tab-presets').tap();
    expect(await fits()).toEqual([]);
    // Bottom-Sheet: Klaviatur ganz im Bild, Seiten scrollen innen
    const kb = (await page.locator('.inst-keys').boundingBox())!;
    expect(kb.y + kb.height).toBeLessThanOrEqual(h);
    const head = (await page.locator('.inst-head').boundingBox())!;
    expect(head.y).toBeGreaterThan(h * 0.15);
  });
}

// Ganz kurzer erster Anschlag: der Worklet lädt noch, das Loslassen darf trotzdem nicht verloren gehen
test('Kurz angetippte Taste klingt nicht endlos weiter', async ({ daw, page }) => {
  page.on('console', (m) => console.log('CONSOLE', m.type(), m.text()));
  page.on('pageerror', (e) => console.log('PAGEERR', e.message));
  await daw.ready();
  await openSheet(page, daw);
  const level = () =>
    page.evaluate(() => {
      const d = new Float32Array(4096);
      let m = 0;
      for (const a of window.fastdaw.engine.masterMeters) {
        a.getFloatTimeDomainData(d);
        for (const v of d) m = Math.max(m, Math.abs(v));
      }
      return m;
    });
  const key = page.locator('.inst-keys .ik-w').nth(3);
  await key.dispatchEvent('pointerdown', { pointerId: 9, bubbles: true });
  await key.dispatchEvent('pointerup', { pointerId: 9, bubbles: true });
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(500);
    console.log('DIAG', await level(), await page.evaluate(() => { const c = window.fastdaw.engine.masterMeters[0].context as AudioContext; return `${c.state} ${c.sampleRate} ${c.currentTime.toFixed(2)}`; }));
  }
  await expect.poll(level, { timeout: 5000 }).toBeGreaterThan(0.001);
  // STRAHL: Release und Echo/Hall sind nach ein paar Sekunden durch
  await expect.poll(level, { timeout: 12000 }).toBeLessThan(1e-4);
});
