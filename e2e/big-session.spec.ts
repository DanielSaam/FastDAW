// Song 4: große Session wie ein echter Song am Handy. 24 Spuren, Stereo-Spur, alle Rack-Effekte
// über die Auswahlliste, Master-Limiter, Wiedergabe und Export ohne Aussetzer im Audio.
import { test, expect } from './fixtures';
import { level } from './wav';

test('24 Spuren mit allen Rack-Effekten: Wiedergabe und Export bleiben sauber', async ({ daw, page }) => {
  test.slow();
  await daw.importAudio([
    { name: 'pad.wav', tone: { seconds: 6, freq: 220, amp: 0.25, channels: 2 } },
    { name: 'drums.wav', tone: { seconds: 6, freq: 0, amp: 0.25, pulseBpm: 120 } },
  ]);
  // Stereo-Datei landet auf einer Stereo-Spur
  const tracks = await daw.tracks();
  expect(tracks[0].stereo).toBe(true);

  await daw.view('mix');
  // Zwei Spuren über "+ KANAL" (Mono und Stereo), der Rest per App bis 24
  await page.locator('.strip-add').tap();
  await daw.menuPick(/^Mono-Spur$/);
  await page.locator('.strip-add').tap();
  await daw.menuPick(/^Stereo-Spur$/);
  await expect.poll(async () => (await daw.tracks()).length).toBe(6);
  await page.evaluate(() => {
    const app = window.fastdaw;
    const src = app.project.tracks[1].clips[0];
    while (app.project.tracks.length < 24) {
      const t = app.addTrack();
      if (!t) break;
      // Jede Spur bekommt ein Stück der Drums, versetzt und leiser
      const i = app.project.tracks.length;
      t.clips.push({ ...src, id: 'big' + i, start: (i % 4) * 0.25, duration: 4 });
      t.volumeDb = -18;
      t.eq.hpf = 80;
      t.eq.bands[1].gain = 3;
      t.comp.on = i % 2 === 0;
    }
    // Eine Bestätigung (Warnung ab 16 Spuren) kann offen sein
    app.changed(true);
  });
  await page.locator('.confirm-box [data-ok]').tap({ timeout: 1000 }).catch(() => {});
  expect((await daw.tracks()).length).toBe(24);

  // Alle Effekte der Auswahlliste einsetzen: je fünf auf Pad und Drums
  const kinds: string[] = [];
  for (const [strip, from] of [[0, 0], [1, 5]] as const) {
    await daw.strip(strip).locator('.fx-module').tap();
    const rack = page.getByRole('dialog', { name: 'FX-Rack' });
    await expect(rack).toBeVisible();
    for (let k = from; k < from + 5; k++) {
      await rack.getByRole('button', { name: 'Effekt einsetzen' }).first().tap();
      const pick = page.locator('.fx-pick').nth(k);
      await pick.tap();
    }
    await rack.getByRole('button', { name: 'Schließen' }).first().tap();
    const id = (await daw.tracks())[strip].id;
    const fx = await page.evaluate((id) => window.fastdaw.track(id)!.fx.map((f) => f.type), id);
    expect(fx).toHaveLength(5);
    kinds.push(...fx);
  }
  expect(new Set(kinds).size).toBe(10);

  // Master: Limiter an
  await page.evaluate(() => {
    window.fastdaw.project.master.limiter.on = true;
    window.fastdaw.changed();
  });

  // Echtzeit-Wiedergabe: 2 s, Meter laufen, keine Fehler
  await daw.play(0, 2);

  // Export: kein NaN, kein Clipping, Signal da, Ausklang von Hall/Echo nach 6 s
  const wav = await daw.bounceToDisk();
  const all = level(wav);
  expect(all.invalid).toBe(0);
  expect(all.clipped).toBe(0);
  expect(all.peakDb).toBeLessThan(-0.2);
  expect(level(wav, 0.5, 5.5).rmsDb).toBeGreaterThan(-30);
  expect(wav.duration).toBeGreaterThan(6.2);

  // Alles zurücknehmen bis zur leeren Session funktioniert ohne Fehler
  for (let i = 0; i < 40; i++) await page.evaluate(() => window.fastdaw.undo());
  await page.screenshot({ path: test.info().outputPath('big.png') });
});
