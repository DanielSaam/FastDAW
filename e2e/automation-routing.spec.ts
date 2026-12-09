// Song 2b: Automation schreiben und lesen, Gruppen, Routing-Ordner, Bounce in Place,
// Loop und Marker. Geprüft wird jeweils am exportierten Audio.
import { test, expect, type Daw } from './fixtures';
import { level, zeroCrossFreq } from './wav';

async function song(daw: Daw) {
  await daw.importAudio([
    { name: 'bass.wav', tone: { seconds: 6, freq: 110, amp: 0.3 } },
    { name: 'keys.wav', tone: { seconds: 6, freq: 440, amp: 0.2 } },
    { name: 'drums.wav', tone: { seconds: 6, freq: 0, amp: 0.25, pulseBpm: 120 } },
  ]);
  return daw.tracks();
}

test('Automation: Fader-Fahrt im WRITE-Modus schreiben und im READ-Modus exportieren', async ({ daw, page }) => {
  const [, keys] = await song(daw);
  await daw.view('mix');
  const s = daw.strip(1);

  await s.locator('.auto-btn').tap();
  await daw.menuPick(/WRITE/);
  await expect.poll(() => page.evaluate((id) => window.fastdaw.track(id)!.auto.mode, keys.id)).toBe('write');

  // Durchlauf ab 0: erst 1,2 s bei 0 dB halten, dann den Fader runterziehen und halten
  await page.evaluate(() => window.fastdaw.locate(0));
  const cap = await daw.center(s.locator('.fader-cap'));
  await daw.top('Play');
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.playing)).toBe(true);
  const finger = await daw.press(cap);
  await page.waitForTimeout(1200);
  for (let i = 1; i <= 8; i++) await finger.move(cap.x, cap.y + i);
  await page.waitForTimeout(1300);
  await finger.release();
  await daw.top('Stop');
  await expect.poll(() => page.evaluate(() => window.fastdaw.engine.playing)).toBe(false);

  const lane = await page.evaluate((id) => window.fastdaw.track(id)!.auto.volume, keys.id);
  expect(lane.length).toBeGreaterThan(1);
  const low = Math.min(...lane.map((p) => p.v));
  expect(low).toBeLessThan(-5);

  await s.locator('.auto-btn').tap();
  await daw.menuPick(/READ/);
  await expect.poll(() => page.evaluate((id) => window.fastdaw.track(id)!.auto.mode, keys.id)).toBe('read');

  // Nur die Keys anhören: vorne 0 dB, hinten so leise wie geschrieben
  await s.locator('.btn-solo').tap();
  const wav = await daw.bounceToDisk();
  expect(zeroCrossFreq(wav, 0.2, 0.9)).toBeCloseTo(440, -1);
  const front = level(wav, 0.2, 0.9).rmsDb;
  const back = level(wav, 2.0, 2.3).rmsDb;
  expect(back - front).toBeLessThan(-4);
  expect(back - front).toBeCloseTo(low, -1);

  // Live-Wiedergabe im READ-Modus: der Fader folgt der Linie
  await page.evaluate(() => window.fastdaw.locate(2.1));
  await daw.top('Play');
  await page.waitForTimeout(400);
  const shown = Number(await s.locator('.lcd-row .lcd').textContent());
  await daw.top('Stop');
  expect(shown).toBeLessThan(-4);
});

test('Gruppen, Routing-Ordner und Bounce in Place', async ({ daw, page }) => {
  const [bass, keys, drums] = await song(daw);
  // Gruppe und Ordner über die App anlegen (die Dialoge prüfen die Unit-Tests), dann per Touch bedienen
  await page.evaluate(([a, b]) => window.fastdaw.createGroup('Rhythm', [a, b]), [bass.id, drums.id]);
  await page.evaluate((k) => window.fastdaw.createFolder('Keys Bus', true, [k]), keys.id);
  await daw.view('mix');

  // Gruppe: Bass-Fader ziehen, Drums laufen mit
  const sBass = daw.strip(0);
  await expect(sBass.locator('.strip-grp')).toBeVisible();
  await daw.fader(sBass, 6);
  const [b1, d1] = [await daw.track(bass.name), await daw.track(drums.name)];
  expect(b1.volumeDb).toBeLessThan(-2);
  expect(d1.volumeDb).toBeCloseTo(b1.volumeDb, 0);

  // Routing-Ordner: eigener Kanalzug; stumm geschaltet verschwinden die Keys aus dem Mix
  const folder = (await daw.tracks()).find((t) => t.kind === 'folder')!;
  expect((await daw.track(keys.name)).folderId).toBe(folder.id);
  const tracks = await page.evaluate(() => window.fastdaw.project.tracks.filter((t) => !t.hidden).map((t) => t.id));
  const fStrip = daw.strip(tracks.indexOf(folder.id));
  const kStrip = daw.strip(tracks.indexOf(keys.id));
  await kStrip.locator('.btn-solo').tap();
  const soloKeys = await daw.bounceToDisk();
  expect(zeroCrossFreq(soloKeys, 0.5, 5)).toBeCloseTo(440, -1);
  await fStrip.locator('.btn-mute').tap();
  const muted = await daw.bounceToDisk();
  expect(level(muted, 0.5, 5).peakDb).toBeLessThan(-80);
  // Ordner-Fader wirkt auf die Keys
  await fStrip.locator('.btn-mute').tap();
  await daw.fader(fStrip, 6);
  const busDb = (await daw.tracks()).find((t) => t.id === folder.id)!.volumeDb;
  const viaBus = await daw.bounceToDisk();
  expect(level(viaBus, 0.5, 5).rmsDb - level(soloKeys, 0.5, 5).rmsDb).toBeCloseTo(busDb, 0);
  await kStrip.locator('.btn-solo').tap();

  // Bounce in Place der Drums mit Fader und Pan: Mix klingt danach gleich
  await page.evaluate((id) => {
    const t = window.fastdaw.track(id)!;
    t.pan = 0.5;
    window.fastdaw.changed();
  }, drums.id);
  const before = await daw.bounceToDisk();
  const count = (await daw.tracks()).length;
  const bounced = await page.evaluate(
    (id) => window.fastdaw.bounceTrack(id, { postFader: true, target: 'new', original: 'mute' }).then((t) => t?.id ?? null),
    drums.id,
  );
  expect(bounced).not.toBeNull();
  expect((await daw.tracks()).length).toBe(count + 1);
  expect((await daw.track(drums.name)).mute).toBe(true);
  const after = await daw.bounceToDisk();
  for (const ch of [0, 1]) expect(level(after, 0.5, 5, ch).rmsDb).toBeCloseTo(level(before, 0.5, 5, ch).rmsDb, 0);

  // Undo nimmt den Bounce samt Stummschaltung zurück
  await daw.top('Rückgängig (Strg+Z)');
  await expect.poll(async () => (await daw.tracks()).length).toBe(count);
  expect((await daw.track(drums.name)).mute).toBe(false);
});

test('Loop und Marker: Wiedergabe bleibt im Loop-Bereich', async ({ daw, page }) => {
  const [bass] = await song(daw);
  // Marker bei Takt 2 über die Taste im Lineal-Eck
  await daw.cursorTo(bass.name, 2);
  await page.getByRole('button', { name: 'Marker setzen' }).tap();
  await expect.poll(() => page.evaluate(() => window.fastdaw.project.markers.map((m) => m.time))).toEqual([2]);

  // Loop-Bereich 1–2 s mit dem Selector ziehen, LOOP an
  const a = await daw.at(bass.name, 1);
  const b = await daw.at(bass.name, 2);
  await daw.drag(a, b);
  const loop = await page.evaluate(() => window.fastdaw.project.loop);
  expect(loop!.start).toBeCloseTo(1, 1);
  expect(loop!.end).toBeCloseTo(2, 1);
  await page.locator('.rc-loop').tap();
  await expect(page.locator('.rc-loop')).toHaveClass(/on/);

  await page.evaluate(() => window.fastdaw.locate(1));
  await daw.top('Play');
  const positions: number[] = [];
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(200);
    positions.push(await page.evaluate(() => window.fastdaw.engine.position()));
  }
  await daw.top('Stop');
  // 2,4 s gespielt, aber nie über das Loop-Ende hinaus; mindestens einmal zurückgesprungen
  expect(Math.max(...positions)).toBeLessThan(loop!.end + 0.1);
  expect(positions.some((p, i) => i > 0 && p < positions[i - 1])).toBe(true);

  // Marker-Sprung mit der Taste "." (nächster Ort)
  await page.evaluate(() => window.fastdaw.locate(0));
  await page.keyboard.press('.');
  await expect.poll(() => page.evaluate(() => window.fastdaw.ui.cursor)).toBeGreaterThan(0.9);
});

test('Export ist reproduzierbar: gleiche Session, gleiches Audio', async ({ daw }) => {
  await song(daw);
  const levels: number[] = [];
  for (let i = 0; i < 16; i++) levels.push(+level(await daw.bounceToDisk(), 0.5, 5).rmsDb.toFixed(2));
  // Früher sprang der Pegel von Mono-Spuren je nach Zustand des Kompressors zufällig um 3 dB
  expect(new Set(levels).size).toBe(1);
});
