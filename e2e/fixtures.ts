// Gemeinsame Bausteine der End-to-End-Tests: App starten, Touch-Gesten, Zustand lesen, Export.
import { test as base, expect, type Page, type Locator, type CDPSession } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { makeWav, parseWav, type Tone, type Wav } from './wav';

/** Kleiner Ausschnitt des App-Zustands, wie ihn die Tests prüfen. */
export interface ClipInfo {
  id: string;
  name: string;
  start: number;
  offset: number;
  duration: number;
  fadeIn?: number;
  fadeOut?: number;
  gainDb?: number;
}

export interface TrackInfo {
  id: string;
  name: string;
  kind?: string;
  volumeDb: number;
  mute: boolean;
  stereo?: boolean;
  hidden?: boolean;
  folderId?: string | null;
  groupId?: string | null;
  clips: ClipInfo[];
}

export class Daw {
  private cdp: CDPSession | null = null;
  /** Fehler in der Seite: am Ende jedes Tests muss die Liste leer sein */
  readonly errors: string[] = [];

  constructor(readonly page: Page) {
    page.on('pageerror', (e) => this.errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') this.errors.push(`console: ${m.text()}`);
    });
  }

  /** Öffnet die App und wartet, bis sie bedienbar ist (Aufnahmen geladen). */
  async open(): Promise<void> {
    await this.page.goto('./');
    await this.ready();
  }

  async ready(): Promise<void> {
    await this.page.waitForFunction(() => {
      const app = (window as unknown as { fastdaw?: { loading: boolean } }).fastdaw;
      return !!app && !app.loading;
    });
  }

  /** Nach einem Reload: App neu laden und bereit warten. */
  async reload(): Promise<void> {
    await this.page.reload();
    await this.ready();
  }

  // ---------- Bedienung ----------

  button(name: string | RegExp): Locator {
    return this.page.getByRole('button', { name, exact: typeof name === 'string' });
  }

  /** Taste in der oberen Leiste antippen (per aria-label). */
  async top(name: string): Promise<void> {
    await this.page.locator('.topbar').getByRole('button', { name, exact: true }).tap();
  }

  async view(v: 'edit' | 'mix'): Promise<void> {
    await this.top(v === 'edit' ? 'Edit-Fenster' : 'Mix-Fenster');
    await expect.poll(() => this.page.evaluate(() => window.fastdaw.ui.view)).toBe(v);
  }

  private async session(): Promise<CDPSession> {
    if (!this.cdp) this.cdp = await this.page.context().newCDPSession(this.page);
    return this.cdp;
  }

  /**
   * Echte Touch-Geste mit einem Finger (über CDP, erzeugt Pointer-Events wie auf Android).
   * holdMs: so lange vor der Bewegung liegen bleiben (langes Drücken).
   */
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, opts: { steps?: number; holdMs?: number; stepMs?: number } = {}): Promise<void> {
    const s = await this.session();
    const steps = opts.steps ?? 12;
    const pt = (x: number, y: number) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
    await s.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(from.x, from.y) });
    if (opts.holdMs) await this.page.waitForTimeout(opts.holdMs);
    for (let i = 1; i <= steps; i++) {
      const k = i / steps;
      await s.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k) });
      if (opts.stepMs) await this.page.waitForTimeout(opts.stepMs);
    }
    await s.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await this.afterGesture();
  }

  /**
   * Pause nach einer Geste wie bei einem Menschen. Chrome erkennt ein Antippen direkt nach dem
   * Loslassen (unter ~300 ms) sonst als Teil einer Doppeltipp-Geste und schickt kein click.
   */
  private async afterGesture(): Promise<void> {
    await this.page.waitForTimeout(350);
  }

  /** Finger aufsetzen und liegen lassen; liefert Funktionen zum Bewegen und Loslassen. */
  async press(at: { x: number; y: number }): Promise<{ move: (x: number, y: number) => Promise<void>; release: () => Promise<void> }> {
    const s = await this.session();
    const pt = (x: number, y: number) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
    await s.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(at.x, at.y) });
    return {
      move: async (x, y) => {
        await s.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(x, y) });
      },
      release: async () => {
        await s.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await this.afterGesture();
      },
    };
  }

  /** Mitte eines Elements in Seitenkoordinaten. */
  async center(l: Locator): Promise<{ x: number; y: number }> {
    const b = await l.boundingBox();
    if (!b) throw new Error('Element nicht sichtbar');
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }

  // ---------- Edit-Fenster ----------

  /** Bildschirmpunkt zu Zeit t (Sekunden) in der Spur `trackName` des Edit-Fensters. */
  async at(trackName: string, t: number): Promise<{ x: number; y: number }> {
    return this.page.evaluate(
      ({ trackName, t }) => {
        const app = window.fastdaw;
        const sc = document.querySelector<HTMLElement>('.edit-scroller')!;
        const track = app.project.tracks.find((x) => x.name === trackName);
        if (!track) throw new Error('Spur fehlt: ' + trackName);
        const lane = document.querySelector<HTMLElement>(`.track-row[data-track="${track.id}"] .lane`)!;
        const lr = lane.getBoundingClientRect();
        const sr = sc.getBoundingClientRect();
        // Lane beginnt nach dem Spurkopf (172 px); Zeit 0 liegt dort minus Scroll
        const x = sr.left + 172 + t * app.ui.pxPerSec - sc.scrollLeft;
        return { x, y: lr.top + lr.height / 2 };
      },
      { trackName, t },
    );
  }

  /** Locator für den Kopf einer Spur im Edit-Fenster. */
  head(trackName: string): Locator {
    return this.page.locator('.track-row', { has: this.page.locator('.th-name', { hasText: trackName }) }).locator('.track-head');
  }

  /** Mit dem Selector-Werkzeug in die Spur tippen: setzt Cursor und wählt die Spur. */
  async cursorTo(trackName: string, t: number): Promise<void> {
    await this.page.evaluate(() => ((window.fastdaw.ui.tool = 'select'), window.fastdaw.emit()));
    const p = await this.at(trackName, t);
    await this.page.touchscreen.tap(p.x, p.y);
    await expect.poll(() => this.page.evaluate(() => window.fastdaw.ui.cursor)).toBeCloseTo(t, 1);
  }

  // ---------- Mix-Fenster ----------

  /** Kanalzug der n-ten sichtbaren Spur (0-basiert) im Mixer. */
  strip(n: number): Locator {
    return this.page.locator('.console-strips > .strip').nth(n);
  }

  /** Fader-Kappe eines Kanalzugs um dy Pixel ziehen (negativ = hoch). */
  async fader(strip: Locator, dy: number): Promise<void> {
    const cap = await this.center(strip.locator('.fader-cap'));
    await this.drag(cap, { x: cap.x, y: cap.y + dy }, { steps: 16 });
  }

  /** Drehknopf (Pan, Send, EQ, Kompressor, FX) durch vertikales Ziehen drehen. */
  async turn(knob: Locator, dy: number): Promise<void> {
    const c = await this.center(knob);
    await this.drag(c, { x: c.x, y: c.y + dy }, { steps: 16 });
  }

  /** Eintrag in einem Popup-Menü wählen (Automationsmodus, Track View …). */
  async menuPick(label: RegExp): Promise<void> {
    await this.page.locator('.popup-menu .menu-item', { hasText: label }).tap();
  }

  // ---------- Zustand ----------

  tracks(): Promise<TrackInfo[]> {
    return this.page.evaluate(() =>
      window.fastdaw.project.tracks.map((t) => ({
        id: t.id,
        name: t.name,
        kind: t.kind,
        volumeDb: t.volumeDb,
        mute: t.mute,
        stereo: t.stereo,
        hidden: t.hidden,
        folderId: t.folderId ?? null,
        groupId: t.groupId ?? null,
        clips: t.clips
          .map((c) => ({ id: c.id, name: c.name, start: c.start, offset: c.offset, duration: c.duration, fadeIn: c.fadeIn, fadeOut: c.fadeOut, gainDb: c.gainDb }))
          .sort((a, b) => a.start - b.start),
      })),
    );
  }

  async track(name: string): Promise<TrackInfo> {
    const t = (await this.tracks()).find((x) => x.name === name);
    if (!t) throw new Error(`Spur ${name} fehlt`);
    return t;
  }

  /** Projekt als JSON mit sortierten Schlüsseln (für Vergleiche vor/nach Undo, Reload usw.). */
  projectJson(): Promise<string> {
    return this.page.evaluate(() =>
      JSON.stringify(window.fastdaw.project, (_k, v) =>
        v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v,
      ),
    );
  }

  /** Wartet, bis die laufende Speicherung in IndexedDB durch ist. */
  async saved(): Promise<void> {
    await this.page.evaluate(() => window.fastdaw.save());
  }

  // ---------- Dateien ----------

  /** Importiert WAVs über das Session-Menü und den Datei-Dialog. */
  async importAudio(files: { name: string; tone: Tone }[]): Promise<void> {
    await this.top('Session-Menü');
    const chooser = this.page.waitForEvent('filechooser');
    await this.page.locator('.panel [data-act=import]').tap();
    const fc = await chooser;
    const before = await this.page.evaluate(() => window.fastdaw.project.tracks.reduce((n, t) => n + t.clips.length, 0));
    await fc.setFiles(files.map((f) => ({ name: f.name, mimeType: 'audio/wav', buffer: makeWav(f.tone) })));
    await expect
      .poll(() => this.page.evaluate(() => window.fastdaw.project.tracks.reduce((n, t) => n + t.clips.length, 0)))
      .toBe(before + files.length);
  }

  /** Bounce to Disk über das Session-Menü; liefert die heruntergeladene WAV. */
  async bounceToDisk(): Promise<Wav & { filename: string }> {
    await this.top('Session-Menü');
    const dl = this.page.waitForEvent('download', { timeout: 60_000 });
    await this.page.locator('.panel [data-act=bounce]').tap();
    const d = await dl;
    const path = await d.path();
    const wav = parseWav(await readFile(path));
    return { ...wav, filename: d.suggestedFilename() };
  }

  /** Spielt ab Position `from` für `seconds` Sekunden (echte Echtzeit-Wiedergabe). */
  async play(from: number, seconds: number): Promise<void> {
    await this.page.evaluate((t) => window.fastdaw.locate(t), from);
    await this.top('Play');
    await expect.poll(() => this.page.evaluate(() => window.fastdaw.engine.playing)).toBe(true);
    await this.page.waitForTimeout(seconds * 1000);
    await this.top('Stop');
    await expect.poll(() => this.page.evaluate(() => window.fastdaw.engine.playing)).toBe(false);
  }
}

type App = import('../src/app').App;
declare global {
  interface Window {
    fastdaw: App;
  }
}

export const test = base.extend<{ daw: Daw }>({
  daw: async ({ page }, use) => {
    const daw = new Daw(page);
    await daw.open();
    await use(daw);
    expect(daw.errors, 'Fehler in der Seite').toEqual([]);
  },
});

export { expect };
