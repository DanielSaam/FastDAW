// Mastering-Konsole im eigenen Fenster der Desktop-App (z. B. auf dem zweiten Bildschirm).
//
// Das zweite Fenster lädt dieselbe Oberfläche mit ?console=1, aber ohne App und Engine: Es zeigt
// nur die Konsole. Das Hauptfenster schickt ihm etwa 30-mal pro Sekunde den Zustand (Einstellungen,
// Meter, Lautheit, Spektrum) als Tauri-Ereignis 'console-state'; das Konsolenfenster schickt
// Bedienungen als 'console-cmd' zurück. Solange das Konsolenfenster lebt, meldet es sich jede
// Sekunde ('hello'), sonst hört das Hauptfenster auf zu senden.
import { emitTo, listen } from '@tauri-apps/api/event';
import { WebviewWindow, getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type { App } from '../app';
import { type MasterBus, normalizeMaster } from '../master';
import type { LoudnessReadout } from '../loudness';
import { NativeMeter } from '../audio/native/meter';
import { type ConsoleHost, type LocalHost, MasteringConsole, type TransportCmd } from './console';

export const CONSOLE_LABEL = 'mastering';
const MAIN_LABEL = 'main';
/** So oft schickt das Hauptfenster den Zustand (ms) */
const SEND_MS = 33;
/** Ohne Lebenszeichen so lange (ms), dann gilt das Konsolenfenster als geschlossen */
const ALIVE_MS = 3000;

interface ConsoleState {
  master: MasterBus;
  masterDb: number;
  mono: boolean;
  compareDb: number | null;
  playing: boolean;
  loopOn: boolean;
  position: number;
  loudness: LoudnessReadout;
  /** Spitze L, RMS L, Spitze R, RMS R */
  meters: [number, number, number, number];
  gr: [number, number];
  sampleRate: number;
  spectrum: number[] | null;
}

type ConsoleCmd =
  | { t: 'hello' }
  | { t: 'bye' }
  | { t: 'edit'; master: MasterBus }
  | { t: 'db'; db: number }
  | { t: 'mono' }
  | { t: 'compare' }
  | { t: 'reset' }
  | { t: 'transport'; cmd: TransportCmd }
  | { t: 'fx' }
  | { t: 'hold'; on: boolean };

/** Konsole in einem eigenen Fenster öffnen (oder das vorhandene nach vorn holen) */
export async function openConsoleWindow(onError: (msg: string) => void): Promise<void> {
  try {
    await openWindow(onError);
  } catch (e) {
    onError(String(e));
  }
}

async function openWindow(onError: (msg: string) => void): Promise<void> {
  const w = await WebviewWindow.getByLabel(CONSOLE_LABEL);
  if (w) {
    await w.unminimize();
    await w.setFocus();
    return;
  }
  const url = `${location.pathname.replace(/[^/]*$/, '')}index.html?console=1`;
  const win = new WebviewWindow(CONSOLE_LABEL, {
    url,
    title: 'FastDAW – Mastering',
    width: 1600,
    height: 900,
    minWidth: 780,
    minHeight: 360,
  });
  void win.once<string>('tauri://error', (e) => onError(String(e.payload)));
}

// ---------------------------------------------------------------- Hauptfenster

/** Hauptfenster-Seite: Zustand senden, Bedienungen ausführen */
export class ConsoleLink {
  private alive = 0;
  private sent = 0;
  private data = new Float32Array(1024);
  private holding = false;

  constructor(
    private app: App,
    private host: LocalHost,
    private onFx: () => void,
  ) {
    void listen<ConsoleCmd>('console-cmd', (e) => this.handle(e.payload));
  }

  /** Ist das Konsolenfenster offen (meldet sich regelmäßig)? Dann laufen die Bilder weiter. */
  get active(): boolean {
    return this.alive > 0 && performance.now() - this.alive <= ALIVE_MS;
  }

  private handle(c: ConsoleCmd): void {
    const app = this.app;
    if (c.t === 'hello') this.alive = performance.now();
    else if (c.t === 'bye') {
      this.alive = 0;
      if (this.holding) this.hold(false);
    } else if (c.t === 'edit') {
      // Gleiche Objekt-Identität behalten (Mixer und FX-Rack halten Verweise)
      Object.assign(app.project.master, normalizeMaster(c.master));
      app.changed();
    } else if (c.t === 'db') this.host.setMasterDb(c.db);
    else if (c.t === 'mono') this.host.toggleMono();
    else if (c.t === 'compare') this.host.toggleCompare();
    else if (c.t === 'reset') this.host.resetLoudness();
    else if (c.t === 'transport') this.host.transport(c.cmd);
    else if (c.t === 'fx') {
      this.onFx();
      void getCurrentWebviewWindow().setFocus();
    } else if (c.t === 'hold') this.hold(c.on);
  }

  /** Eine Geste im Konsolenfenster ist ein Undo-Schritt (wie die Zeiger-Klammer in main.ts) */
  private hold(on: boolean): void {
    if (on === this.holding) return;
    this.holding = on;
    if (on) this.app.holdHistory();
    else this.app.releaseHistory();
  }

  /** Jedes Bild: bei offenem Konsolenfenster den Zustand schicken */
  tick(): void {
    const now = performance.now();
    if (!this.alive || now - this.alive > ALIVE_MS || now - this.sent < SEND_MS) return;
    this.sent = now;
    const h = this.host;
    const meter = (a: AnalyserNode): [number, number] => {
      a.getFloatTimeDomainData(this.data);
      let sum = 0;
      let peak = 0;
      for (const v of this.data) {
        sum += v * v;
        peak = Math.max(peak, Math.abs(v));
      }
      return [peak, Math.sqrt(sum / this.data.length)];
    };
    const [pl, rl] = meter(h.meters[0]);
    const [pr, rr] = meter(h.meters[1]);
    const spec = h.spectrum();
    const state: ConsoleState = {
      master: h.master,
      masterDb: h.masterDb,
      mono: h.mono,
      compareDb: h.compareDb,
      playing: h.playing,
      loopOn: h.loopOn,
      position: h.position,
      // JSON kennt kein -Infinity (würde null)
      loudness: mapNumbers(h.loudness, (v) => (Number.isFinite(v) ? v : NEG_INF)),
      meters: [pl, rl, pr, rr],
      gr: [...h.gr] as [number, number],
      sampleRate: h.sampleRate,
      spectrum: spec ? Array.from(spec, (v) => Math.round(v * 10) / 10) : null,
    };
    void emitTo(CONSOLE_LABEL, 'console-state', state);
  }
}

// ---------------------------------------------------------------- Konsolenfenster

/** Konsolenfenster-Seite: Zustand aus dem Hauptfenster, Bedienungen dorthin */
class RemoteHost implements ConsoleHost {
  state: ConsoleState | null = null;
  /** Zeitpunkt der letzten eigenen Änderung */
  editedAt = 0;
  private fake: [NativeMeter, NativeMeter] = [new NativeMeter(48000), new NativeMeter(48000)];

  private send(c: ConsoleCmd): void {
    void emitTo(MAIN_LABEL, 'console-cmd', c);
  }

  private get s(): ConsoleState {
    return this.state!;
  }
  get master() {
    return this.s.master;
  }
  get masterDb() {
    return this.s.masterDb;
  }
  get mono() {
    return this.s.mono;
  }
  get compareDb() {
    return this.s.compareDb;
  }
  get playing() {
    return this.s.playing;
  }
  get loopOn() {
    return this.s.loopOn;
  }
  get position() {
    return this.s.position;
  }
  get loudness() {
    return this.s.loudness;
  }
  get meters() {
    const m = this.s.meters;
    this.fake[0].set(m[0], m[1]);
    this.fake[1].set(m[2], m[3]);
    return this.fake as unknown as [AnalyserNode, AnalyserNode];
  }
  get gr() {
    return this.s.gr;
  }
  get sampleRate() {
    return this.s.sampleRate;
  }
  spectrum() {
    return this.s.spectrum ? Float32Array.from(this.s.spectrum) : null;
  }
  edit(fn: (m: MasterBus) => void) {
    fn(this.s.master);
    this.editedAt = performance.now();
    this.send({ t: 'edit', master: this.s.master });
  }
  setMasterDb(db: number) {
    this.s.masterDb = db;
    this.editedAt = performance.now();
    this.send({ t: 'db', db });
  }
  toggleMono() {
    this.send({ t: 'mono' });
  }
  toggleCompare() {
    this.send({ t: 'compare' });
  }
  resetLoudness() {
    this.send({ t: 'reset' });
  }
  transport(cmd: TransportCmd) {
    this.send({ t: 'transport', cmd });
  }
  openFx() {
    this.send({ t: 'fx' });
  }
  hold(on: boolean) {
    this.send({ t: 'hold', on });
  }
  hello() {
    this.send({ t: 'hello' });
  }
  bye() {
    this.send({ t: 'bye' });
  }
}

/** Start im Konsolenfenster (main.ts bei ?console=1) */
export async function bootConsoleWindow(root: HTMLElement): Promise<void> {
  document.documentElement.classList.add('desktop-app', 'console-window');
  const host = new RemoteHost();
  const con = new MasteringConsole(host, { window: true });
  root.append(con.el);
  const wait = h('div', 'mc-wait', 'Warte auf das Hauptfenster …');
  root.append(wait);
  let key = '';
  await listen<ConsoleState>('console-state', (e) => {
    const first = !host.state;
    // Einstellungen nicht überschreiben, solange hier gedreht wird (das Hauptfenster hinkt hinterher)
    if (host.state && (con.busy || performance.now() - host.editedAt < 500)) {
      e.payload.master = host.state.master;
      e.payload.masterDb = host.state.masterDb;
    }
    e.payload.loudness = mapNumbers(e.payload.loudness, (v) => (v <= NEG_INF ? -Infinity : v));
    host.state = e.payload;
    if (first) {
      wait.remove();
      con.open();
    }
    const k = JSON.stringify([e.payload.master, e.payload.masterDb, e.payload.mono, e.payload.compareDb, e.payload.playing, e.payload.loopOn]);
    if (k !== key) {
      key = k;
      con.render();
    }
  });
  host.hello();
  setInterval(() => host.hello(), 1000);
  window.addEventListener('pagehide', () => host.bye());
  // Gesten als ein Undo-Schritt im Hauptfenster
  window.addEventListener('pointerdown', () => host.hold(true), true);
  const up = () => setTimeout(() => host.hold(false), 0);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space') {
      e.preventDefault();
      host.transport('play');
    } else if (e.key === 'Enter' || e.key === 'Home') host.transport('start');
    else if (e.key.toLowerCase() === 'l') host.transport('loop');
  });
  let last = performance.now();
  const loop = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (host.state) con.tick(dt);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

/** Ersatz für -Infinity in Ereignissen */
const NEG_INF = -1e9;

function mapNumbers<T extends object>(o: T, fn: (v: number) => number): T {
  const r = { ...o } as Record<string, unknown>;
  for (const k in r) if (typeof r[k] === 'number') r[k] = fn(r[k] as number);
  return r as T;
}

function h(tag: string, cls: string, text: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}
