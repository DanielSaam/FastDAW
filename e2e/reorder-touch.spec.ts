// Spuren per Finger umsortieren (Edit: Griff am Spurkopf, Mixer: langes Drücken auf den Scribble-Strip).
import { test, expect, type Daw } from './fixtures';


const NAMES = ['eins', 'zwei', 'drei'];

/** Drei kurze Spuren, benannt nach ihrer Reihenfolge */
async function three(daw: Daw): Promise<void> {
  await daw.importAudio(NAMES.map((name, i) => ({ name: `${name}.wav`, tone: { seconds: 2, freq: 220 * (i + 1), amp: 0.2 } })));
  await daw.page.evaluate((names) => {
    const app = window.fastdaw;
    names.forEach((n, i) => (app.project.tracks[i].name = n));
    app.changed(true);
  }, NAMES);
}

test('Edit: Spur am Griff per Touch nach oben ziehen', async ({ daw }) => {
  await three(daw);
  const grip = await daw.center(daw.head('drei').locator('.th-grip'));
  const top = await daw.head('eins').boundingBox();
  await daw.drag(grip, { x: grip.x, y: top!.y + 4 }, { steps: 14, stepMs: 16 });
  expect((await daw.tracks()).map((t) => t.name)).toEqual(['drei', 'eins', 'zwei', 'Audio 4']);
});

test('Mixer: Kanalzug nach langem Drücken auf den Scribble-Strip verschieben', async ({ daw }) => {
  await three(daw);
  await daw.view('mix');
  const from = await daw.center(daw.strip(2).locator('.scribble'));
  const to = await daw.strip(0).boundingBox();
  await daw.drag(from, { x: to!.x + 6, y: from.y }, { steps: 14, stepMs: 16, holdMs: 600 });
  expect((await daw.tracks()).map((t) => t.name)).toEqual(['drei', 'eins', 'zwei', 'Audio 4']);
});

// Auf Android bricht Chrome den Pointer beim langen Drücken ab (Textauswahl/Kontextmenü), die
// Touch-Events laufen aber weiter. Das Umsortieren muss dem Finger trotzdem bis zum Loslassen folgen.
test('Mixer: Umsortieren übersteht pointercancel beim langen Drücken (Android)', async ({ daw, page }) => {
  await three(daw);
  await daw.view('mix');
  // Wie Android: jeder Touch-Pointer wird kurz nach dem Aufsetzen abgebrochen
  await page.evaluate(() => {
    window.addEventListener(
      'pointerdown',
      (e) => {
        if (e.pointerType !== 'touch') return;
        setTimeout(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: e.pointerId, pointerType: 'touch', bubbles: true })), 420);
      },
      true,
    );
  });
  const from = await daw.center(daw.strip(2).locator('.scribble'));
  const to = await daw.strip(0).boundingBox();
  const f = await daw.press(from);
  await page.waitForTimeout(650);
  await expect(page.locator('.reorder-ghost')).toBeVisible();
  for (let i = 1; i <= 12; i++) await f.move(from.x + (to!.x + 6 - from.x) * (i / 12), from.y);
  await f.release();
  expect((await daw.tracks()).map((t) => t.name)).toEqual(['drei', 'eins', 'zwei', 'Audio 4']);
  await expect(page.locator('.reorder-ghost')).toHaveCount(0);
});

test('Mixer: Scribble-Strip lässt sich nicht markieren (langes Drücken = Umsortieren)', async ({ daw, page }) => {
  await daw.view('mix');
  await expect(daw.strip(0).locator('.scribble-name')).toHaveCSS('user-select', 'none');
  // Kein Eingabefeld: Firefox (Android) markiert darin trotz user-select den Text
  await expect(page.locator('.scribble input')).toHaveCount(0);
});

test('Edit: Umsortieren am Griff übersteht pointercancel mitten im Ziehen', async ({ daw, page }) => {
  await three(daw);
  const grip = await daw.center(daw.head('drei').locator('.th-grip'));
  const top = (await daw.head('eins').boundingBox())!;
  const f = await daw.press(grip);
  for (let i = 1; i <= 4; i++) await f.move(grip.x, grip.y - i * 6);
  await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, pointerType: 'touch', bubbles: true })));
  for (let i = 1; i <= 10; i++) await f.move(grip.x, grip.y - 24 + (top.y + 4 - (grip.y - 24)) * (i / 10));
  await f.release();
  expect((await daw.tracks()).map((t) => t.name)).toEqual(['drei', 'eins', 'zwei', 'Audio 4']);
});

test('Spurmenü: Nach oben / Nach unten (Edit und Mixer)', async ({ daw, page }) => {
  await three(daw);
  const names = async () => (await daw.tracks()).map((t) => t.name);
  await daw.head('drei').locator('.th-name').tap();
  await daw.menuPick(/Nach oben/);
  expect(await names()).toEqual(['eins', 'drei', 'zwei', 'Audio 4']);
  await daw.head('eins').locator('.th-name').tap();
  await daw.menuPick(/Nach unten/);
  expect(await names()).toEqual(['drei', 'eins', 'zwei', 'Audio 4']);
  // Ganz oben: „Nach oben“ ist gesperrt
  await daw.head('drei').locator('.th-name').tap();
  await expect(page.locator('.popup-menu .menu-item', { hasText: /Nach oben/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.locator('.popup-menu')).toHaveCount(0);

  await daw.view('mix');
  await daw.strip(3).locator('.scribble').tap();
  await daw.menuPick(/Nach oben/);
  expect(await names()).toEqual(['drei', 'eins', 'Audio 4', 'zwei']);
});

test('Edit: Loop-Bereich und Cursor enden an der letzten Spur, „+ Neue Spur“ bleibt frei', async ({ daw, page }) => {
  await three(daw);
  await page.evaluate(() => {
    const app = window.fastdaw;
    app.setLoop({ start: 0, end: 4 });
    app.locate(0.5);
  });
  const add = page.locator('.add-track').first();
  const ab = (await add.boundingBox())!;
  for (const sel of ['.loop-shade', '.edit-cursor', '.grid-lines']) {
    const b = (await page.locator(sel).boundingBox())!;
    expect(b.y + b.height, sel).toBeLessThanOrEqual(ab.y + 1);
  }
  // Ganz oben liegt an der Taste die Taste selbst
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.add-track') !== null, { x: ab.x + ab.width - 8, y: ab.y + ab.height / 2 });
  expect(hit).toBe(true);
});

test('Touch-Protokoll (?touchlog) zeigt Events und das Umsortieren', async ({ daw, page }) => {
  await page.goto('./?touchlog');
  await daw.ready();
  await three(daw);
  const log = page.locator('.touch-log');
  await expect(log).toBeVisible();
  const grip = await daw.center(daw.head('drei').locator('.th-grip'));
  const top = (await daw.head('eins').boundingBox())!;
  await daw.drag(grip, { x: grip.x, y: top.y + 4 }, { steps: 10, stepMs: 16 });
  await expect(log).toContainText('reorder begin drei');
  await expect(log).toContainText('moveTrack → true');
  // Bleibt beim nächsten Laden an, bis ?touchlog=0
  await page.goto('./?touchlog=0');
  await daw.ready();
  await expect(log).toHaveCount(0);
});
