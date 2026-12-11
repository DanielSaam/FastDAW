// Piano Roll: Noten eines MIDI-Clips zeichnen und bearbeiten. Vollbild über dem Edit-Fenster,
// für den Finger gebaut (ein Finger bearbeitet, zwei Finger scrollen und zoomen), mit Maus und
// Tastatur genauso bedienbar.
//
// Werkzeuge: Stift (setzen, ziehen, Länge), Pinsel (malt Noten im Raster), Auswahl (Rahmen),
// Radierer, Schere. Dazu Raster, Akkord-Stempel, Tonleiter-Markierung, Ghost Notes der anderen
// Instrument-Spuren, Velocity-Spur, Slide-Noten und Werkzeuge wie Quantisieren, Strum, Arpeggio.
//
// Gezeichnet wird in vier Canvas-Flächen, nur wenn sich etwas ändert; der Playhead ist ein
// DOM-Strich, der per transform wandert (siehe perf-Regeln in ui/frameloop.ts).

import { INK } from './theme';
import type { App } from '../app';
import type { Clip, Track } from '../model';
import { popupMenu } from './menu';
import { instrumentSheet } from './instrument';
import { isPortrait } from './portrait';
import {
  CHORDS,
  KEY_NAMES,
  type Note,
  PPQ,
  SCALES,
  SNAP_VALUES,
  type SnapValue,
  VEL_DEFAULT,
  arpeggiate,
  chop,
  chordSteps,
  clampPitch,
  clampVel,
  flip,
  floorTo,
  humanize,
  inScale,
  isBlack,
  legato,
  noteName,
  notesEnd,
  quantize,
  reverse,
  roundTo,
  secToTicks,
  snapTicks,
  snapToScale,
  sortNotes,
  strum,
  ticksToSec,
} from '../midi/notes';

type Tool = 'draw' | 'paint' | 'select' | 'erase' | 'slice';

const TOOLS: { id: Tool; icon: string; label: string; title: string }[] = [
  { id: 'draw', icon: '✎', label: 'STIFT', title: 'Stift: tippen setzt eine Note, ziehen verschiebt, rechter Rand ändert die Länge (1)' },
  { id: 'paint', icon: '▤', label: 'PINSEL', title: 'Pinsel: über das Raster wischen malt Noten (2)' },
  { id: 'select', icon: '⬚', label: 'AUSWAHL', title: 'Auswahl: Rahmen aufziehen, Auswahl verschieben (3)' },
  { id: 'erase', icon: '⌫', label: 'RADIER', title: 'Radierer: antippen oder darüber wischen löscht (4)' },
  { id: 'slice', icon: '✂', label: 'SCHERE', title: 'Schere: senkrecht über Noten wischen teilt sie am Raster (5)' },
];

const KEYS_W = 46;
const RULER_H = 20;
const VEL_H = 64;
const MIN_ROW = 8;
const MAX_ROW = 32;
const EDGE_PX = 10;
const LONG_PRESS_MS = 450;
const TAP_SLOP = 8;
/** So lange klingt eine Taste beim Vorhören (Note setzen, verschieben) */
const PREVIEW_S = 0.35;

/** Gemeinsame Einstellungen aller Piano Rolls (gelten über Clips hinweg, nicht im Undo) */
interface RollPrefs {
  tool: Tool;
  snap: SnapValue;
  chord: string | null;
  key: number;
  scale: string;
  scaleSnap: boolean;
  ghost: boolean;
  vel: boolean;
}

const PREFS_KEY = 'fastdaw.pianoRoll';

function loadPrefs(): RollPrefs {
  const def: RollPrefs = { tool: 'draw', snap: '1/16', chord: null, key: 0, scale: 'chrom', scaleSnap: false, ghost: true, vel: true };
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<RollPrefs>;
    return {
      tool: TOOLS.some((t) => t.id === raw.tool) ? raw.tool! : def.tool,
      snap: SNAP_VALUES.includes(raw.snap as SnapValue) ? raw.snap! : def.snap,
      chord: CHORDS.some((c) => c.id === raw.chord) ? raw.chord! : null,
      key: typeof raw.key === 'number' && raw.key >= 0 && raw.key < 12 ? raw.key : 0,
      scale: SCALES.some((s) => s.id === raw.scale) ? raw.scale! : 'chrom',
      scaleSnap: raw.scaleSnap === true,
      ghost: raw.ghost !== false,
      vel: raw.vel !== false,
    };
  } catch {
    return def;
  }
}

interface Ghost {
  p: number;
  t: number;
  d: number;
  color: string;
}

/** Was ein Finger auf der Notenfläche gerade tut */
type Gesture =
  | { kind: 'move'; notes: Note[]; orig: { t: number; p: number }[]; t0: number; p0: number; grabT: number; moved: boolean; tapNote: Note | null; created: boolean }
  | { kind: 'resize'; notes: Note[]; orig: number[]; t0: number; anchor: Note }
  | { kind: 'paint'; p: number; last: number }
  | { kind: 'rect'; x0: number; y0: number; x1: number; y1: number; add: boolean }
  | { kind: 'erase' }
  | { kind: 'slice'; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'pan'; x: number; y: number; sl: number; st: number };

export class PianoRoll {
  readonly el: HTMLElement;
  private clipId: string | null = null;
  private prefs = loadPrefs();
  /** Ausgewählte Noten (Objekte aus clip.midi.notes) */
  private sel = new Set<Note>();
  /** Länge und Anschlag der zuletzt gesetzten/angefassten Note (wie in FL: neue Noten übernehmen sie) */
  private lastLen = PPQ / 4;
  private lastVel = VEL_DEFAULT;
  /** Zwischenablage (Ticks relativ zur ersten Note) */
  private clipboard: Note[] = [];

  // Ansicht
  private ppt = 0.1;
  private rowH = 16;
  /** Tick am linken Rand */
  private scrollT = 0;
  /** px vom oberen Rand der ganzen Klaviatur (Note 127) */
  private scrollY = 0;

  private bar: HTMLElement;
  private lcd: HTMLElement;
  private body: HTMLElement;
  private keys: HTMLCanvasElement;
  private ruler: HTMLCanvasElement;
  private grid: HTMLCanvasElement;
  private vel: HTMLCanvasElement;
  private velHead: HTMLElement;
  private playhead: HTMLElement;
  private size = { w: 0, h: 0 };
  private dirty = false;
  private frame: number | null = null;
  private lastPlayX = NaN;

  onClose: () => void = () => {};

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'piano-roll hidden';
    this.el.innerHTML = `
      <div class="pr-bar">
        <button class="pr-btn pr-close" data-act="close" title="Zurück zum Edit-Fenster (Esc)">✕</button>
        <button class="pr-btn pr-inst" data-act="inst" title="Instrument der Spur: Synth oder Sampler, Presets und Regler"><b></b><small></small></button>
        <div class="pr-tools">${TOOLS.map((t) => `<button class="pr-btn pr-tool" data-tool="${t.id}" title="${t.title}"><i>${t.icon}</i><small>${t.label}</small></button>`).join('')}</div>
        <button class="pr-btn pr-snap" data-act="snap" title="Raster der Piano Roll"><small>RASTER</small><b></b></button>
        <button class="pr-btn pr-chord" data-act="chord" title="Akkord-Stempel: der Stift setzt ganze Akkorde"><small>AKKORD</small><b></b></button>
        <button class="pr-btn pr-scale" data-act="scale" title="Tonleiter: markiert ihre Töne, wahlweise rasten Noten darauf ein"><small>SKALA</small><b></b></button>
        <button class="pr-btn pr-menu" data-act="tools" title="Werkzeuge: Quantisieren, Legato, Strum, Arpeggio, Humanisieren, Transponieren …"><small>EDIT</small><b>▾</b></button>
        <button class="pr-btn pr-tog pr-ghost" data-act="ghost" title="Ghost Notes: Noten der anderen Instrument-Spuren blass im Hintergrund"><small>GHOST</small><b>◌</b></button>
        <div class="pr-lcd" title="Note unter dem Finger"></div>
        <button class="pr-btn pr-tog pr-loop" data-act="loop" title="Clip im Loop abspielen"><small>LOOP</small><b>⟲</b></button>
        <button class="pr-btn pr-rec" data-act="rec" title="Noten aufnehmen: MIDI-Keyboard oder Klaviatur links (mit LOOP: Overdub in diesen Clip)"><b>●</b></button>
        <button class="pr-btn pr-play" data-act="play" title="Wiedergabe (Leertaste)"><b>▶</b></button>
        <span class="pr-break" aria-hidden="true"></span>
      </div>
      <div class="pr-body">
        <canvas class="pr-corner-cv" aria-hidden="true"></canvas>
        <canvas class="pr-ruler"></canvas>
        <canvas class="pr-keys"></canvas>
        <canvas class="pr-grid"></canvas>
        <div class="pr-vel-head"><b>VEL</b><small></small></div>
        <canvas class="pr-vel"></canvas>
        <div class="pr-playhead"></div>
      </div>`;
    this.bar = this.el.querySelector('.pr-bar')!;
    this.lcd = this.el.querySelector('.pr-lcd')!;
    this.body = this.el.querySelector('.pr-body')!;
    this.keys = this.el.querySelector('.pr-keys')!;
    this.ruler = this.el.querySelector('.pr-ruler')!;
    this.grid = this.el.querySelector('.pr-grid')!;
    this.vel = this.el.querySelector('.pr-vel')!;
    this.velHead = this.el.querySelector('.pr-vel-head')!;
    this.playhead = this.el.querySelector('.pr-playhead')!;

    this.bar.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b) return;
      if (b.dataset.tool) {
        this.prefs.tool = b.dataset.tool as Tool;
        this.savePrefs();
        this.renderBar();
        return;
      }
      void this.barAction(b.dataset.act ?? '', b);
    });
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        this.size = { w: this.grid.clientWidth, h: this.grid.clientHeight };
        this.redraw();
      }).observe(this.body);
    }
    this.installGrid();
    this.installKeys();
    this.installRuler();
    this.installVel();
    this.installKeyboard();
  }

  get isOpen(): boolean {
    return this.clipId !== null;
  }

  /** Öffnet die Piano Roll für einen MIDI-Clip */
  open(clipId: string): void {
    const found = this.app.findClip(clipId);
    if (!found?.clip.midi) return;
    this.clipId = clipId;
    this.sel.clear();
    this.el.classList.remove('hidden');
    this.body.classList.toggle('no-vel', !this.prefs.vel);
    this.size = { w: this.grid.clientWidth, h: this.grid.clientHeight };
    this.fitView(found.clip);
    this.render();
    // Schon beim Öffnen laden: der erste Anschlag auf der Klaviatur klingt sofort
    this.app.live.warm(found.track);
  }

  close(): void {
    if (!this.clipId) return;
    this.clipId = null;
    this.el.classList.add('hidden');
    this.onClose();
  }

  private get ctx(): { track: Track; clip: Clip; notes: Note[] } | null {
    const f = this.app.findClip(this.clipId);
    if (!f?.clip.midi) return null;
    return { track: f.track, clip: f.clip, notes: f.clip.midi.notes };
  }

  /** Neu zeichnen nach einer Änderung im Projekt (auch Undo/Redo) */
  render(): void {
    if (!this.clipId) return;
    const c = this.ctx;
    if (!c) return this.close();
    // Nach Undo sind es neue Notenobjekte: Auswahl auf die noch vorhandenen beschränken
    const live = new Set(c.notes);
    for (const n of [...this.sel]) if (!live.has(n)) this.sel.delete(n);
    this.renderBar();
    this.redraw();
  }

  private renderBar(): void {
    const c = this.ctx;
    if (!c) return;
    const inst = c.track.instrument;
    const ib = this.bar.querySelector('.pr-inst')!;
    ib.querySelector('b')!.textContent = c.track.name;
    ib.querySelector('small')!.textContent = inst ? (inst.kind === 'sampler' ? `SAMPLER · ${inst.sampler?.name ?? ''}` : inst.preset || 'SYNTH') : '';
    ib.setAttribute('style', `--c:${c.track.color}`);
    for (const b of this.bar.querySelectorAll<HTMLElement>('[data-tool]')) b.classList.toggle('on', b.dataset.tool === this.prefs.tool);
    this.bar.querySelector('.pr-snap b')!.textContent = this.prefs.snap;
    this.bar.querySelector('.pr-chord b')!.textContent = this.prefs.chord ? CHORDS.find((x) => x.id === this.prefs.chord)!.label : '—';
    this.bar.querySelector('.pr-chord')!.classList.toggle('on', !!this.prefs.chord);
    const sc = SCALES.find((s) => s.id === this.prefs.scale)!;
    this.bar.querySelector('.pr-scale b')!.textContent = this.prefs.scale === 'chrom' ? '—' : `${KEY_NAMES[this.prefs.key]} ${sc.label.slice(0, 5)}`;
    this.bar.querySelector('.pr-scale')!.classList.toggle('on', this.prefs.scale !== 'chrom');
    this.bar.querySelector('.pr-ghost')!.classList.toggle('on', this.prefs.ghost);
    const p = this.app.project;
    const r = this.clipRange(c.clip);
    this.bar.querySelector('.pr-loop')!.classList.toggle('on', p.loopOn && !!p.loop && Math.abs(p.loop.start - r.start) < 1e-3 && Math.abs(p.loop.end - r.end) < 1e-3);
    this.bar.querySelector('.pr-play b')!.textContent = this.app.engine.playing ? '■' : '▶';
    this.bar.querySelector('.pr-play')!.classList.toggle('on', this.app.engine.playing);
    this.bar.querySelector('.pr-rec')!.classList.toggle('on', this.app.engine.noteRecording);
    this.bar.querySelector('.pr-rec')!.classList.toggle('armed', !!c.track.armed);
    this.velHead.querySelector('small')!.textContent = this.sel.size ? `${this.sel.size} SEL` : '';
    // Ruhezustand: Überblick über den Clip
    if (!this.gesture) {
      const { from, to } = this.window(c.clip);
      const bars = Math.round(((to - from) / this.barTicks) * 100) / 100;
      this.lcd.textContent = `${c.notes.length} NOTEN · ${bars} TAKT${bars === 1 ? '' : 'E'}`;
    }
  }

  private savePrefs(): void {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
    } catch {
      /* egal */
    }
  }

  // ---------- Geometrie ----------

  private get barTicks(): number {
    return PPQ * this.app.project.beatsPerBar;
  }

  private get step(): number {
    return snapTicks(this.prefs.snap);
  }

  private x(t: number): number {
    return (t - this.scrollT) * this.ppt;
  }

  private tickAt(x: number): number {
    return x / this.ppt + this.scrollT;
  }

  private y(p: number): number {
    return (127 - p) * this.rowH - this.scrollY;
  }

  private pitchAt(y: number): number {
    return clampPitch(127 - Math.floor((y + this.scrollY) / this.rowH));
  }

  /** Sichtbarer Bereich des Clips in Ticks ab Pattern-Anfang */
  private window(c: Clip): { from: number; to: number } {
    return this.app.midiClipTicks(c);
  }

  /** Bereich des Clips auf der Timeline (s) */
  private clipRange(c: Clip): { start: number; end: number } {
    return { start: c.start, end: c.start + c.duration };
  }

  private fitView(c: Clip): void {
    const { from, to } = this.window(c);
    const w = Math.max(200, this.size.w || 600);
    const span = Math.max(this.barTicks, to - from);
    this.ppt = w / (span * 1.04);
    this.scrollT = from - span * 0.01;
    const h = Math.max(120, this.size.h || 250);
    // Hochformat: höhere Zeilen, damit Tasten und Noten unter den Finger passen
    this.rowH = h < 300 ? 14 : isPortrait() ? 22 : 18;
    const notes = c.midi!.notes;
    const mid = notes.length ? notes.reduce((s, n) => s + n.p, 0) / notes.length : 60;
    this.scrollY = (127 - mid) * this.rowH - h / 2;
    this.clampScroll();
  }

  private clampScroll(): void {
    const h = this.size.h || 250;
    this.scrollY = Math.max(0, Math.min(128 * this.rowH - h, this.scrollY));
    const c = this.ctx?.clip;
    const maxT = c ? Math.max(this.window(c).to, notesEnd(c.midi!.notes)) + this.barTicks * 4 : this.barTicks * 8;
    this.scrollT = Math.max(-this.barTicks * 0.25, Math.min(maxT, this.scrollT));
    this.ppt = Math.max(0.004, Math.min(2, this.ppt));
  }

  // ---------- Zeichnen ----------

  private recKey = '';

  private redraw(): void {
    this.dirty = true;
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (!this.dirty || !this.clipId) return;
      this.dirty = false;
      this.draw();
    });
  }

  private canvas(cv: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
    if (cv.width !== W || cv.height !== H) {
      cv.width = W;
      cv.height = H;
    }
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    return g;
  }

  private draw(): void {
    const c = this.ctx;
    if (!c) return;
    const { w, h } = this.size;
    if (w <= 0 || h <= 0) return;
    this.drawKeys(h);
    this.drawRuler(c.clip, w);
    this.drawGrid(c, w, h);
    if (this.prefs.vel) this.drawVel(c, w);
    this.lastPlayX = NaN;
    this.tick();
  }

  private drawKeys(h: number): void {
    const g = this.canvas(this.keys, KEYS_W, h);
    const lo = Math.max(0, this.pitchAt(h) - 1), hi = Math.min(127, this.pitchAt(0) + 1);
    const r = this.rowH;
    g.fillStyle = '#111';
    g.fillRect(0, 0, KEYS_W, h);
    // Weiße Tasten wie am Instrument: reichen jeweils bis zur Mitte der benachbarten schwarzen
    for (let p = lo; p <= hi; p++) {
      if (isBlack(p)) continue;
      const top = this.y(p) - (p < 127 && isBlack(p + 1) ? r / 2 : 0);
      const bot = this.y(p) + r + (p > 0 && isBlack(p - 1) ? r / 2 : 0);
      const grad = g.createLinearGradient(0, 0, KEYS_W, 0);
      const on = p === this.pressedKey;
      grad.addColorStop(0, on ? '#8fc6ec' : '#d9d6cb');
      grad.addColorStop(0.15, on ? '#a9d6f5' : '#f7f5ee');
      grad.addColorStop(1, on ? '#b9e0fa' : '#fbfaf5');
      g.fillStyle = grad;
      g.fillRect(0, top, KEYS_W - 1, bot - top - 1);
      g.fillStyle = '#8b887e';
      g.fillRect(0, bot - 1, KEYS_W - 1, 1);
      if (p % 12 === 0 && r >= 9) {
        g.fillStyle = '#444';
        g.font = `bold ${Math.min(10, r - 2)}px Tahoma, sans-serif`;
        g.textBaseline = 'middle';
        g.textAlign = 'right';
        g.fillText(noteName(p), KEYS_W - 4, this.y(p) + r / 2 + 0.5);
        g.textAlign = 'left';
      }
    }
    // Schwarze Tasten darüber, kürzer, mit Glanzkante
    for (let p = lo; p <= hi; p++) {
      if (!isBlack(p)) continue;
      const y = this.y(p);
      const bw = Math.round(KEYS_W * 0.6);
      g.fillStyle = p === this.pressedKey ? '#2f6f9f' : '#161616';
      g.fillRect(0, y, bw, r);
      g.fillStyle = 'rgba(255,255,255,0.18)';
      g.fillRect(bw - 3, y + 1, 2, r - 2);
      g.fillStyle = '#000';
      g.fillRect(0, y + r - 1, bw, 1);
    }
    g.fillStyle = '#000';
    g.fillRect(KEYS_W - 1, 0, 1, h);
  }

  private drawRuler(c: Clip, w: number): void {
    const g = this.canvas(this.ruler, w, RULER_H);
    g.fillStyle = INK.rulerBg;
    g.fillRect(0, 0, w, RULER_H);
    const { from, to } = this.window(c);
    // Clip-Bereich hell, Rest dunkler
    g.fillStyle = INK.rulerClip;
    g.fillRect(this.x(from), 0, (to - from) * this.ppt, RULER_H);
    const bar = this.barTicks;
    const beat = PPQ;
    const t0 = Math.floor(this.tickAt(0) / beat) * beat;
    const t1 = this.tickAt(w);
    g.font = 'bold 10px Tahoma, sans-serif';
    g.textBaseline = 'top';
    const barPx = bar * this.ppt;
    const every = barPx < 28 ? Math.ceil(28 / barPx) : 1;
    for (let t = Math.max(0, t0); t <= t1; t += beat) {
      const x = Math.round(this.x(t)) + 0.5;
      const isBar = t % bar === 0;
      if (!isBar && beat * this.ppt < 10) continue;
      g.fillStyle = INK.rulerText;
      g.fillRect(x, isBar ? 0 : RULER_H - 6, 1, isBar ? RULER_H : 6);
      const n = t / bar;
      if (isBar && n % every === 0) g.fillText(String(n + 1), x + 3, 3);
    }
    // Clip-Grenzen als Klammern
    g.fillStyle = this.ctx!.track.color;
    g.fillRect(this.x(from), RULER_H - 3, (to - from) * this.ppt, 3);
    g.fillStyle = '#000';
    g.fillRect(0, RULER_H - 1, w, 1);
  }

  private drawGrid(c: { track: Track; clip: Clip; notes: Note[] }, w: number, h: number): void {
    const g = this.canvas(this.grid, w, h);
    const lo = this.pitchAt(h), hi = this.pitchAt(0);
    const { key, scale } = this.prefs;
    // Zeilen: weiße und schwarze Tasten, Töne außerhalb der Tonleiter dunkler
    for (let p = lo; p <= hi; p++) {
      const y = this.y(p);
      const out = scale !== 'chrom' && !inScale(p, key, scale);
      g.fillStyle = out ? '#14171b' : isBlack(p) ? '#1d2227' : '#262c33';
      if (scale !== 'chrom' && !out && ((p - key) % 12 + 12) % 12 === 0) g.fillStyle = '#2c3540';
      g.fillRect(0, y, w, this.rowH);
      g.fillStyle = p % 12 === 0 ? '#3c4651' : '#1a1e23';
      g.fillRect(0, y + this.rowH - 1, w, 1);
    }
    // Außerhalb des Clips abdunkeln
    const { from, to } = this.window(c.clip);
    g.fillStyle = 'rgba(0,0,0,0.38)';
    const xa = this.x(from), xb = this.x(to);
    if (xa > 0) g.fillRect(0, 0, xa, h);
    if (xb < w) g.fillRect(xb, 0, w - xb, h);
    // Senkrechte Linien: Raster, Zählzeiten, Takte
    const step = this.step;
    const bar = this.barTicks;
    const lines = (every: number, style: string) => {
      if (every * this.ppt < 5) return;
      g.fillStyle = style;
      for (let t = Math.max(0, Math.floor(this.tickAt(0) / every) * every); t <= this.tickAt(w); t += every) g.fillRect(Math.round(this.x(t)), 0, 1, h);
    };
    if (this.prefs.snap !== 'AUS') lines(step, '#2f363e');
    lines(PPQ, '#3a424c');
    lines(bar, '#55606c');
    // Clip-Ende als helle Linie
    g.fillStyle = c.track.color;
    g.fillRect(Math.round(xb), 0, 1, h);

    // Ghost Notes: andere Instrument-Spuren (und andere MIDI-Clips dieser Spur) blass dahinter
    if (this.prefs.ghost) {
      for (const n of this.ghosts(c.clip)) {
        const x = this.x(n.t), y = this.y(n.p);
        const nw = Math.max(2, n.d * this.ppt);
        if (x > w || x + nw < 0 || y > h || y + this.rowH < 0) continue;
        // Blass in der Farbe ihrer Spur, damit man sieht, woher sie kommen
        g.globalAlpha = 0.16;
        g.fillStyle = n.color;
        g.fillRect(x, y + 1, nw, this.rowH - 2);
        g.globalAlpha = 0.55;
        g.strokeStyle = mix(n.color, '#ffffff', 0.35);
        g.strokeRect(x + 0.5, y + 1.5, nw - 1, this.rowH - 3);
        g.globalAlpha = 1;
      }
    }

    // Gerade aufgenommene Noten (noch nicht im Clip): rot umrandet, wachsen mit
    const rec = this.app.recordingNotes(c.track.id);
    if (rec) {
      const origin = c.clip.start - c.clip.offset;
      const bpm = this.app.project.bpm;
      for (const n of rec.notes) {
        const x = this.x(secToTicks(n.t - origin, bpm)), y = this.y(n.p);
        const nw = Math.max(3, secToTicks(n.d, bpm) * this.ppt);
        if (x > w || x + nw < 0 || y > h || y + this.rowH < 0) continue;
        g.fillStyle = 'rgba(227, 38, 28, 0.55)';
        roundRect(g, x, y + 1, nw, this.rowH - 2, Math.min(3, this.rowH / 4));
        g.fill();
        g.lineWidth = 1;
        g.strokeStyle = '#ff8a80';
        roundRect(g, x + 0.5, y + 1.5, nw - 1, this.rowH - 3, Math.min(3, this.rowH / 4));
        g.stroke();
      }
    }

    // Noten
    const color = c.track.color;
    g.font = `bold ${Math.min(10, this.rowH - 4)}px Tahoma, sans-serif`;
    g.textBaseline = 'middle';
    for (const n of c.notes) {
      const x = this.x(n.t), y = this.y(n.p);
      const nw = Math.max(3, n.d * this.ppt);
      if (x > w || x + nw < 0 || y > h || y + this.rowH < 0) continue;
      const selected = this.sel.has(n);
      const outside = n.t + n.d <= from || n.t >= to;
      const k = 0.45 + (n.v / 127) * 0.55;
      g.globalAlpha = outside ? 0.35 : 1;
      if (n.m) {
        g.fillStyle = '#5a5f66';
      } else {
        g.fillStyle = mix(color, '#000', 1 - k);
      }
      roundRect(g, x, y + 1, nw, this.rowH - 2, Math.min(3, this.rowH / 4));
      g.fill();
      // Glanzkante oben, Längengriff rechts
      g.fillStyle = 'rgba(255,255,255,0.28)';
      g.fillRect(x + 1, y + 2, nw - 2, 1);
      g.fillStyle = 'rgba(0,0,0,0.35)';
      if (nw > 10) g.fillRect(x + nw - 3, y + 3, 1, this.rowH - 6);
      if (n.s) {
        // Slide-Note: Pfeil am Anfang
        g.fillStyle = '#fff';
        g.beginPath();
        g.moveTo(x + 2, y + 3);
        g.lineTo(x + Math.min(10, nw - 2), y + this.rowH / 2);
        g.lineTo(x + 2, y + this.rowH - 3);
        g.closePath();
        g.fill();
      }
      g.lineWidth = selected ? 2 : 1;
      g.strokeStyle = selected ? '#fff' : 'rgba(0,0,0,0.75)';
      roundRect(g, x + 0.5, y + 1.5, nw - 1, this.rowH - 3, Math.min(3, this.rowH / 4));
      g.stroke();
      g.lineWidth = 1;
      if (nw > 26 && this.rowH >= 12) {
        g.fillStyle = n.m ? '#ccc' : 'rgba(0,0,0,0.75)';
        g.fillText(noteName(n.p), x + (n.s ? 12 : 4), y + this.rowH / 2 + 0.5);
      }
      g.globalAlpha = 1;
    }

    // Auswahlrahmen / Schnittlinie der laufenden Geste
    const ge = this.gesture;
    if (ge?.kind === 'rect') {
      g.fillStyle = 'rgba(99,240,255,0.12)';
      g.strokeStyle = '#63f0ff';
      const rx = Math.min(ge.x0, ge.x1), ry = Math.min(ge.y0, ge.y1);
      g.fillRect(rx, ry, Math.abs(ge.x1 - ge.x0), Math.abs(ge.y1 - ge.y0));
      g.strokeRect(rx + 0.5, ry + 0.5, Math.abs(ge.x1 - ge.x0), Math.abs(ge.y1 - ge.y0));
    } else if (ge?.kind === 'slice') {
      const x = this.x(this.snapT(this.tickAt(ge.x0), true));
      g.fillStyle = '#ff5a4a';
      g.fillRect(Math.round(x) - 1, Math.min(ge.y0, ge.y1), 2, Math.abs(ge.y1 - ge.y0) + this.rowH);
    }
  }

  private drawVel(c: { track: Track; notes: Note[] }, w: number): void {
    const g = this.canvas(this.vel, w, VEL_H);
    g.fillStyle = '#15181c';
    g.fillRect(0, 0, w, VEL_H);
    g.fillStyle = '#23282e';
    for (const k of [0.25, 0.5, 0.75]) g.fillRect(0, Math.round(VEL_H - 4 - k * (VEL_H - 8)), w, 1);
    const any = this.sel.size > 0;
    for (const n of c.notes) {
      const x = this.x(n.t);
      if (x < -4 || x > w + 4) continue;
      const hgt = (n.v / 127) * (VEL_H - 8);
      const dim = any && !this.sel.has(n);
      g.fillStyle = dim ? '#4a5058' : n.m ? '#777' : c.track.color;
      g.fillRect(Math.round(x), VEL_H - 4 - hgt, 2, hgt);
      // LED-Kappe oben
      g.fillStyle = dim ? '#6b7178' : '#f2f0e8';
      g.fillRect(Math.round(x) - 2, VEL_H - 4 - hgt - 2, 6, 3);
    }
    g.fillStyle = '#000';
    g.fillRect(0, 0, w, 1);
  }

  /** Noten anderer MIDI-Clips, die zeitlich hier liegen, umgerechnet auf dieses Pattern */
  private ghosts(c: Clip): Ghost[] {
    const p = this.app.project;
    const origin = c.start - c.offset;
    const vs = c.start - 0.001, ve = c.start + c.duration + 0.001;
    const out: Ghost[] = [];
    for (const t of p.tracks) {
      if (!t.instrument || t.hidden) continue;
      for (const o of t.clips) {
        if (o === c || !o.midi || o.start > ve || o.start + o.duration < vs) continue;
        const shift = secToTicks(o.start - o.offset - origin, p.bpm);
        const a = secToTicks(o.offset, p.bpm), b = secToTicks(o.offset + o.duration, p.bpm);
        for (const n of o.midi.notes) if (n.t < b && n.t + n.d > a && !n.m) out.push({ p: n.p, t: n.t + shift, d: n.d, color: t.color });
      }
    }
    return out;
  }

  /** Playhead (läuft per transform, zeichnet nichts neu; nur beim Aufnehmen wachsen Noten) */
  tick(): void {
    if (!this.clipId) return;
    const c = this.ctx;
    if (!c) return;
    const e = this.app.engine;
    const rec = e.noteRecording ? this.app.recordingNotes(c.track.id) : null;
    const recKey = rec ? `${rec.notes.length}/${rec.held}` : '';
    if (rec?.held || recKey !== this.recKey) {
      this.recKey = recKey;
      this.redraw();
    }
    const pos = e.playing ? e.position() : this.app.ui.cursor;
    const t = secToTicks(pos - (c.clip.start - c.clip.offset), this.app.project.bpm);
    const x = Math.round(this.x(t));
    if (x === this.lastPlayX) return;
    this.lastPlayX = x;
    const vis = x >= 0 && x <= this.size.w;
    this.playhead.style.transform = `translateX(${KEYS_W + (vis ? x : -9999)}px)`;
    this.playhead.classList.toggle('playing', e.playing);
  }

  // ---------- Bearbeiten ----------

  /** Ticks auf das Raster: down = abrunden (Zelle), sonst runden */
  private snapT(t: number, round = false): number {
    if (this.prefs.snap === 'AUS') return Math.max(0, Math.round(t));
    return Math.max(0, round ? roundTo(t, this.step) : floorTo(t, this.step));
  }

  private snapP(p: number): number {
    return this.prefs.scaleSnap && this.prefs.scale !== 'chrom' ? snapToScale(p, this.prefs.key, this.prefs.scale) : p;
  }

  private noteAt(x: number, y: number): Note | null {
    const c = this.ctx;
    if (!c) return null;
    const p = this.pitchAt(y);
    const t = this.tickAt(x);
    // Oberste (zuletzt gezeichnete) zuerst
    for (let i = c.notes.length - 1; i >= 0; i--) {
      const n = c.notes[i];
      const w = Math.max(3, n.d * this.ppt);
      if (n.p === p && x >= this.x(n.t) - 1 && x <= this.x(n.t) + w + 1 && t >= n.t - 2 / this.ppt) return n;
    }
    return null;
  }

  /** Nahe am rechten Rand einer Note (Länge ziehen)? */
  private nearEnd(n: Note, x: number, touch: boolean): boolean {
    const xe = this.x(n.t + n.d);
    const w = n.d * this.ppt;
    const reach = Math.min(touch ? EDGE_PX * 1.6 : EDGE_PX, w * 0.4);
    return x >= xe - reach && x <= xe + (touch ? 6 : 2);
  }

  private commit(structural = false): void {
    const c = this.ctx;
    if (!c) return;
    sortNotes(c.notes);
    this.app.changed(structural);
  }

  /** Nach einer Geste: Clip bis zum nächsten Takt verlängern, wenn Noten über das Ende hinausgehen */
  private growClip(): void {
    const c = this.ctx;
    if (!c) return;
    const end = notesEnd(c.notes);
    const { to } = this.window(c.clip);
    if (end <= to + 1) return;
    const bar = this.barTicks;
    const newTo = Math.ceil(end / bar - 1e-6) * bar;
    c.clip.duration = ticksToSec(newTo, this.app.project.bpm) - c.clip.offset;
    this.app.changed(true);
  }

  private addNotes(p: number, t: number): Note[] {
    const c = this.ctx!;
    const steps = chordSteps(this.prefs.chord);
    const made: Note[] = [];
    for (const s of steps) {
      let pp = clampPitch(p + s);
      if (this.prefs.chord && this.prefs.scaleSnap) pp = this.snapP(pp);
      if (made.some((m) => m.p === pp)) continue;
      const n: Note = { p: pp, t, d: this.lastLen, v: this.lastVel };
      c.notes.push(n);
      made.push(n);
    }
    return made;
  }

  private preview(p: number, vel = this.lastVel): void {
    const c = this.ctx;
    if (!c || this.app.engine.playing) return;
    this.app.live.tap(c.track, p, vel, PREVIEW_S);
  }

  private previewChord(notes: Note[]): void {
    const c = this.ctx;
    if (!c || this.app.engine.playing) return;
    for (const n of notes.slice(0, 6)) this.app.live.tap(c.track, n.p, n.v, PREVIEW_S);
  }

  private showLcd(n: Note | null, extra = ''): void {
    const bpb = this.app.project.beatsPerBar;
    if (!n) {
      this.lcd.textContent = extra;
      return;
    }
    const beat = Math.floor(n.t / PPQ);
    const pos = `${Math.floor(beat / bpb) + 1}.${(beat % bpb) + 1}.${Math.floor((n.t % PPQ) / (PPQ / 4)) + 1}`;
    this.lcd.textContent = `${noteName(n.p)}  ${pos}  V${n.v}${extra ? '  ' + extra : ''}`;
  }

  // ---------- Gesten auf der Notenfläche ----------

  private gesture: Gesture | null = null;
  private pressedKey = -1;

  private installGrid(): void {
    const el = this.grid;
    const pts = new Map<number, { x: number; y: number }>();
    let pinch: { d: number; dx: number; dy: number; mx: number; my: number; ppt: number; rowH: number; t: number; p: number } | null = null;
    let down = { x: 0, y: 0, time: 0, touch: false };
    let longTimer: number | null = null;
    let lastTap = { time: 0, note: null as Note | null };
    const local = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const cancelLong = () => {
      if (longTimer !== null) clearTimeout(longTimer);
      longTimer = null;
    };

    el.addEventListener('pointerdown', (e) => {
      if (!this.ctx) return;
      el.setPointerCapture(e.pointerId);
      const pt = local(e);
      pts.set(e.pointerId, pt);
      if (pts.size === 2) {
        // Zweiter Finger: laufende Geste zurücknehmen, ab jetzt scrollen und zoomen
        cancelLong();
        this.abortGesture();
        const [a, b] = [...pts.values()];
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), dx: Math.abs(a.x - b.x), dy: Math.abs(a.y - b.y), mx, my, ppt: this.ppt, rowH: this.rowH, t: this.tickAt(mx), p: (my + this.scrollY) / this.rowH };
        return;
      }
      if (pts.size > 2) return;
      down = { x: pt.x, y: pt.y, time: performance.now(), touch: e.pointerType === 'touch' };
      // Mittlere Maustaste oder Alt: verschieben
      if (e.button === 1 || (e.altKey && e.pointerType === 'mouse')) {
        this.gesture = { kind: 'pan', x: pt.x, y: pt.y, sl: this.scrollT, st: this.scrollY };
        return;
      }
      // Rechte Maustaste: löschen wie mit dem Radierer
      if (e.button === 2) {
        this.gesture = { kind: 'erase' };
        this.eraseAt(pt.x, pt.y);
        return;
      }
      this.startGesture(pt.x, pt.y, e.shiftKey, down.touch);
      const hit = this.noteAt(pt.x, pt.y);
      if (hit) {
        longTimer = window.setTimeout(() => {
          longTimer = null;
          // Langes Drücken auf einer Note: Notenmenü (nur wenn sie nicht bewegt wurde)
          const g = this.gesture;
          if (g && ((g.kind === 'move' && !g.moved) || g.kind === 'resize')) {
            this.abortGesture();
            void this.noteMenu(hit, el);
          }
        }, LONG_PRESS_MS);
      }
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('pointermove', (e) => {
      const pt = local(e);
      if (!pts.has(e.pointerId)) {
        // Maus ohne Taste: Cursor zeigt, was ein Klick täte
        if (e.pointerType === 'mouse') this.hover(pt.x, pt.y);
        return;
      }
      pts.set(e.pointerId, pt);
      if (pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        const dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
        // Waagerecht gespreizt: Zeit zoomen, senkrecht: Tonhöhe zoomen
        if (pinch.dx > 40 && dx > 10) this.ppt = pinch.ppt * (dx / pinch.dx);
        if (pinch.dy > 40 && dy > 10) this.rowH = Math.max(MIN_ROW, Math.min(MAX_ROW, pinch.rowH * (dy / pinch.dy)));
        this.clampScroll();
        this.scrollT = pinch.t - mx / this.ppt;
        this.scrollY = pinch.p * this.rowH - my;
        this.clampScroll();
        this.redraw();
        return;
      }
      if (Math.hypot(pt.x - down.x, pt.y - down.y) > TAP_SLOP) cancelLong();
      this.moveGesture(pt.x, pt.y);
    });
    const end = (e: PointerEvent, cancel: boolean) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      cancelLong();
      if (pinch) {
        if (pts.size === 0) pinch = null;
        return;
      }
      const pt = local(e);
      const tap = Math.hypot(pt.x - down.x, pt.y - down.y) <= TAP_SLOP && performance.now() - down.time < 400;
      if (cancel) {
        this.abortGesture();
        return;
      }
      const g = this.gesture;
      // Doppeltipp auf eine Note löscht sie (Stift und Pinsel)
      const tapped = g?.kind === 'move' && !g.created ? g.tapNote : g?.kind === 'resize' ? g.anchor : null;
      if (tap && tapped) {
        const now = performance.now();
        if (lastTap.note === tapped && now - lastTap.time < 350) {
          this.gesture = null;
          if (g?.kind === 'resize') g.notes.forEach((n, i) => (n.d = g.orig[i]));
          this.deleteNotes([tapped]);
          lastTap = { time: 0, note: null };
          return;
        }
        lastTap = { time: now, note: tapped };
      }
      this.endGesture(pt.x, pt.y, tap);
    };
    el.addEventListener('pointerup', (e) => end(e, false));
    el.addEventListener('pointercancel', (e) => end(e, true));
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const pt = { x: e.offsetX, y: e.offsetY };
        if (e.ctrlKey || e.metaKey) {
          const t = this.tickAt(pt.x);
          this.ppt *= Math.exp(-e.deltaY * 0.002);
          this.clampScroll();
          this.scrollT = t - pt.x / this.ppt;
        } else if (e.altKey) {
          const p = (pt.y + this.scrollY) / this.rowH;
          this.rowH = Math.max(MIN_ROW, Math.min(MAX_ROW, this.rowH * Math.exp(-e.deltaY * 0.002)));
          this.scrollY = p * this.rowH - pt.y;
        } else if (e.shiftKey) this.scrollT += (e.deltaY || e.deltaX) / this.ppt;
        else {
          this.scrollY += e.deltaY;
          this.scrollT += e.deltaX / this.ppt;
        }
        this.clampScroll();
        this.redraw();
      },
      { passive: false },
    );
  }

  private hover(x: number, y: number): void {
    const n = this.noteAt(x, y);
    const tool = this.prefs.tool;
    let cur = 'crosshair';
    if (tool === 'erase') cur = 'not-allowed';
    else if (tool === 'slice') cur = 'col-resize';
    else if (n) cur = this.nearEnd(n, x, false) ? 'ew-resize' : 'move';
    else if (tool === 'select') cur = 'default';
    if (this.grid.style.cursor !== cur) this.grid.style.cursor = cur;
    this.showLcd(n, n ? '' : noteName(this.pitchAt(y)));
  }

  private startGesture(x: number, y: number, add: boolean, touch: boolean): void {
    const tool = this.prefs.tool;
    const hit = this.noteAt(x, y);
    if (tool === 'erase') {
      this.gesture = { kind: 'erase' };
      this.eraseAt(x, y);
      return;
    }
    if (tool === 'slice') {
      this.gesture = { kind: 'slice', x0: x, y0: y, x1: x, y1: y };
      this.redraw();
      return;
    }
    if (hit && (tool === 'draw' || tool === 'paint' || tool === 'select')) {
      // Angefasste Note: gehört sie zur Auswahl, geht die ganze Auswahl mit
      if (!this.sel.has(hit)) {
        if (!add) this.sel.clear();
        this.sel.add(hit);
      }
      const notes = [...this.sel];
      this.lastLen = hit.d;
      this.lastVel = hit.v;
      if (this.nearEnd(hit, x, touch)) {
        this.gesture = { kind: 'resize', notes, orig: notes.map((n) => n.d), t0: this.tickAt(x), anchor: hit };
      } else {
        this.gesture = { kind: 'move', notes, orig: notes.map((n) => ({ t: n.t, p: n.p })), t0: this.tickAt(x), p0: hit.p, grabT: hit.t, moved: false, tapNote: hit, created: false };
      }
      this.preview(hit.p, hit.v);
      this.showLcd(hit);
      this.renderBar();
      this.redraw();
      return;
    }
    if (tool === 'select') {
      if (!add) this.sel.clear();
      this.gesture = { kind: 'rect', x0: x, y0: y, x1: x, y1: y, add };
      this.renderBar();
      this.redraw();
      return;
    }
    // Stift/Pinsel auf leerer Fläche: Note (bzw. Akkord) setzen, Ziehen verschiebt sie gleich
    const p = this.snapP(this.pitchAt(y));
    const t = this.snapT(this.tickAt(x));
    const made = this.addNotes(p, t);
    this.sel = new Set(made);
    this.previewChord(made);
    this.showLcd(made[0] ?? null);
    if (tool === 'paint') this.gesture = { kind: 'paint', p, last: t };
    else this.gesture = { kind: 'move', notes: made, orig: made.map((n) => ({ t: n.t, p: n.p })), t0: this.tickAt(x), p0: p, grabT: t, moved: false, tapNote: null, created: true };
    this.commit();
    this.renderBar();
  }

  private moveGesture(x: number, y: number): void {
    const g = this.gesture;
    const c = this.ctx;
    if (!g || !c) return;
    switch (g.kind) {
      case 'pan':
        this.scrollT = g.sl - (x - g.x) / this.ppt;
        this.scrollY = g.st - (y - g.y);
        this.clampScroll();
        this.redraw();
        return;
      case 'move': {
        // Zeit: Anfang der angefassten Note rastet ein, die anderen gehen gleich weit mit
        const dtRaw = this.tickAt(x) - g.t0;
        const target = this.prefs.snap === 'AUS' ? g.grabT + dtRaw : roundTo(g.grabT + dtRaw, this.step);
        let dt = Math.round(target - g.grabT);
        const minT = Math.min(...g.orig.map((o) => o.t));
        if (minT + dt < 0) dt = -minT;
        let dp = this.snapP(this.pitchAt(y)) - g.p0;
        const ps = g.orig.map((o) => o.p);
        dp = Math.max(-Math.min(...ps), Math.min(127 - Math.max(...ps), dp));
        if (!g.moved && dt === 0 && dp === 0) return;
        const pitchChanged = g.notes[0] && g.notes[0].p !== g.orig[0].p + dp;
        g.moved = true;
        g.notes.forEach((n, i) => {
          n.t = g.orig[i].t + dt;
          n.p = g.orig[i].p + dp;
        });
        if (pitchChanged && g.notes.length) this.previewChord(g.notes);
        this.showLcd(g.notes.find((n) => n === g.tapNote) ?? g.notes[0]);
        this.commit();
        this.redraw();
        return;
      }
      case 'resize': {
        const dtRaw = this.tickAt(x) - g.t0;
        const step = this.prefs.snap === 'AUS' ? 1 : this.step;
        const anchorEnd = g.anchor.t + g.orig[g.notes.indexOf(g.anchor)];
        const newEnd = this.prefs.snap === 'AUS' ? anchorEnd + dtRaw : roundTo(anchorEnd + dtRaw, step);
        const dd = Math.round(newEnd - anchorEnd);
        g.notes.forEach((n, i) => (n.d = Math.max(step === 1 ? 10 : Math.min(step, g.orig[i]), g.orig[i] + dd)));
        this.lastLen = g.anchor.d;
        this.showLcd(g.anchor, `L ${fmtLen(g.anchor.d)}`);
        this.commit();
        this.redraw();
        return;
      }
      case 'paint': {
        // Pinsel: an jeder neuen Rasterzelle eine Note (Tonhöhe folgt dem Finger)
        const t = this.snapT(this.tickAt(x));
        const len = Math.max(this.lastLen, 1);
        const p = this.snapP(this.pitchAt(y));
        if (t >= g.last + len || t <= g.last - len) {
          const pos = t > g.last ? g.last + Math.floor((t - g.last) / len) * len : t;
          if (c.notes.some((n) => n.t === pos && n.p === p)) return;
          const made = this.addNotes(p, pos);
          for (const n of made) this.sel.add(n);
          g.last = pos;
          g.p = p;
          this.previewChord(made);
          this.commit();
          this.redraw();
        }
        return;
      }
      case 'rect': {
        g.x1 = x;
        g.y1 = y;
        const t0 = this.tickAt(Math.min(g.x0, x)), t1 = this.tickAt(Math.max(g.x0, x));
        const p0 = this.pitchAt(Math.max(g.y0, y)), p1 = this.pitchAt(Math.min(g.y0, y));
        if (!g.add) this.sel.clear();
        for (const n of c.notes) if (n.p >= p0 && n.p <= p1 && n.t < t1 && n.t + n.d > t0) this.sel.add(n);
        this.renderBar();
        this.redraw();
        return;
      }
      case 'erase':
        this.eraseAt(x, y);
        return;
      case 'slice':
        g.x1 = x;
        g.y1 = y;
        this.redraw();
        return;
    }
  }

  private endGesture(x: number, y: number, tap: boolean): void {
    const g = this.gesture;
    this.gesture = null;
    const c = this.ctx;
    if (!g || !c) return;
    if (g.kind === 'move') {
      if (tap && g.tapNote && !g.created) {
        // Antippen einer Note wählt nur sie
        this.sel = new Set([g.tapNote]);
      } else if (g.created) {
        // Neu gesetzte Noten bleiben nicht gewählt (sonst wirkte die Velocity-Spur nur auf sie)
        this.sel.clear();
      }
      this.renderBar();
      this.growClip();
    } else if (g.kind === 'resize' || g.kind === 'paint') {
      if (g.kind === 'paint') this.sel.clear();
      else if (tap) this.sel = new Set([g.anchor]);
      this.renderBar();
      this.growClip();
    } else if (g.kind === 'rect' && tap && !g.add) {
      this.sel.clear();
      this.renderBar();
    } else if (g.kind === 'slice') {
      const t = this.snapT(this.tickAt(g.x0), true);
      const p0 = this.pitchAt(Math.max(g.y0, y)), p1 = this.pitchAt(Math.min(g.y0, y));
      const cut = c.notes.filter((n) => n.p >= p0 && n.p <= p1 && n.t < t && n.t + n.d > t);
      for (const n of cut) {
        const right: Note = { ...n, t, d: n.t + n.d - t };
        delete right.s;
        n.d = t - n.t;
        c.notes.push(right);
      }
      if (cut.length) this.commit();
      void x;
    }
    this.redraw();
  }

  /** Laufende Geste zurücknehmen (zweiter Finger, pointercancel): Undo-Klammer holt den Stand zurück */
  private abortGesture(): void {
    const g = this.gesture;
    this.gesture = null;
    const c = this.ctx;
    if (!g || !c) return;
    if (g.kind === 'move') {
      if (g.created) {
        const drop = new Set(g.notes);
        c.notes.splice(0, c.notes.length, ...c.notes.filter((n) => !drop.has(n)));
        this.sel.clear();
      } else g.notes.forEach((n, i) => Object.assign(n, g.orig[i]));
      this.commit();
    } else if (g.kind === 'resize') {
      g.notes.forEach((n, i) => (n.d = g.orig[i]));
      this.commit();
    }
    this.redraw();
  }

  private eraseAt(x: number, y: number): void {
    const n = this.noteAt(x, y);
    if (n) this.deleteNotes([n]);
  }

  private deleteNotes(notes: Note[]): void {
    const c = this.ctx;
    if (!c || !notes.length) return;
    const drop = new Set(notes);
    c.notes.splice(0, c.notes.length, ...c.notes.filter((n) => !drop.has(n)));
    for (const n of notes) this.sel.delete(n);
    this.commit();
    this.renderBar();
    this.redraw();
  }

  // ---------- Klaviatur, Lineal, Velocity ----------

  private installKeys(): void {
    const el = this.keys;
    let drag: { y: number; st: number; moved: boolean; p: number } | null = null;
    // Gehaltene Tasten je Finger: klingen, solange der Finger liegt (und werden aufgenommen)
    const held = new Map<number, number>();
    const release = (id: number): void => {
      const p = held.get(id);
      if (p === undefined) return;
      held.delete(id);
      this.app.noteOff(p);
    };
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      const r = el.getBoundingClientRect();
      const y = e.clientY - r.top;
      const p = this.pitchAt(y);
      if (!held.size) drag = { y: e.clientY, st: this.scrollY, moved: false, p };
      // Taste antippen spielt den Ton (wie am Instrument), gehalten klingt er weiter
      this.pressedKey = p;
      const c = this.ctx;
      if (c) {
        release(e.pointerId);
        held.set(e.pointerId, p);
        this.app.noteOn(p, this.lastVel || 100, performance.now(), c.track);
      }
      this.redraw();
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag || !el.hasPointerCapture(e.pointerId) || held.size > 1) return;
      if (Math.abs(e.clientY - drag.y) > TAP_SLOP) drag.moved = true;
      if (!drag.moved) return;
      // Wird gescrollt: der Ton hört auf
      release(e.pointerId);
      this.pressedKey = -1;
      this.scrollY = drag.st - (e.clientY - drag.y);
      this.clampScroll();
      this.redraw();
    });
    const end = (e: PointerEvent) => {
      release(e.pointerId);
      if (held.size) return;
      drag = null;
      this.pressedKey = -1;
      this.redraw();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.scrollY += e.deltaY;
        this.clampScroll();
        this.redraw();
      },
      { passive: false },
    );
  }

  private installRuler(): void {
    const el = this.ruler;
    let drag: { x: number; sl: number; moved: boolean } | null = null;
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, sl: this.scrollT, moved: false };
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag || !el.hasPointerCapture(e.pointerId)) return;
      if (Math.abs(e.clientX - drag.x) > TAP_SLOP) drag.moved = true;
      if (!drag.moved) return;
      this.scrollT = drag.sl - (e.clientX - drag.x) / this.ppt;
      this.clampScroll();
      this.redraw();
    });
    el.addEventListener('pointerup', (e) => {
      if (drag && !drag.moved) {
        // Antippen: Wiedergabe-Cursor dorthin (auf das Raster)
        const c = this.ctx;
        if (c) {
          const r = el.getBoundingClientRect();
          const t = this.snapT(this.tickAt(e.clientX - r.left), true);
          this.app.locate(c.clip.start - c.clip.offset + ticksToSec(t, this.app.project.bpm));
          this.lastPlayX = NaN;
          this.tick();
        }
      }
      drag = null;
    });
    el.addEventListener('pointercancel', () => (drag = null));
  }

  private installVel(): void {
    const el = this.vel;
    let last: number | null = null;
    const apply = (e: PointerEvent) => {
      const c = this.ctx;
      if (!c) return;
      const r = el.getBoundingClientRect();
      const x = e.clientX - r.left;
      const v = clampVel(((VEL_H - 4 - (e.clientY - r.top)) / (VEL_H - 8)) * 127);
      // Alle Noten zwischen letzter und jetziger Fingerposition (Wischen über viele Noten)
      const a = Math.min(last ?? x, x) - 4, b = Math.max(last ?? x, x) + 4;
      last = x;
      const pool = this.sel.size ? c.notes.filter((n) => this.sel.has(n)) : c.notes;
      let hit = pool.filter((n) => this.x(n.t) >= a && this.x(n.t) <= b);
      if (!hit.length && e.type === 'pointerdown') {
        // Antippen neben eine Note: die nächste innerhalb von 14 px
        const near = pool.map((n) => ({ n, d: Math.abs(this.x(n.t) - x) })).filter((o) => o.d < 14).sort((p, q) => p.d - q.d);
        if (near[0]) hit = pool.filter((n) => n.t === near[0].n.t);
      }
      if (!hit.length) return;
      for (const n of hit) n.v = v;
      this.lastVel = v;
      this.showLcd(hit[0]);
      this.commit();
      this.redraw();
    };
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      last = null;
      apply(e);
    });
    el.addEventListener('pointermove', (e) => {
      if (el.hasPointerCapture(e.pointerId)) apply(e);
    });
    const end = () => (last = null);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  // ---------- Tastatur (Desktop) ----------

  private installKeyboard(): void {
    window.addEventListener(
      'keydown',
      (e) => {
        if (!this.isOpen) return;
        const tag = (e.target as HTMLElement).tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
        if (document.querySelector('.rename-backdrop, .menu-backdrop, .inst-backdrop')) return;
        const mod = e.ctrlKey || e.metaKey;
        const k = e.key.toLowerCase();
        let handled = true;
        if (e.key === 'Escape') this.close();
        else if (e.key === 'Delete' || e.key === 'Backspace') this.deleteNotes([...this.sel]);
        else if (mod && k === 'a') this.selectAll();
        else if (mod && k === 'c') this.copy();
        else if (mod && k === 'x') {
          this.copy();
          this.deleteNotes([...this.sel]);
        } else if (mod && k === 'v') this.paste();
        else if (mod && (k === 'b' || k === 'd')) this.duplicate();
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') this.transpose((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 12 : 1));
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') this.nudge(e.key === 'ArrowRight' ? 1 : -1);
        else if (!mod && k === 'q') this.apply((n) => quantize(n, this.step), 'Quantisiert');
        else if (!mod && ['1', '2', '3', '4', '5'].includes(e.key)) {
          this.prefs.tool = TOOLS[Number(e.key) - 1].id;
          this.savePrefs();
          this.renderBar();
        } else handled = false;
        if (handled) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      },
      true,
    );
  }

  // ---------- Werkzeuge ----------

  /** Auswahl oder (ohne Auswahl) alle Noten */
  private targets(): Note[] {
    const c = this.ctx;
    if (!c) return [];
    return this.sel.size ? c.notes.filter((n) => this.sel.has(n)) : c.notes;
  }

  private apply(fn: (notes: Note[]) => void, msg: string): void {
    const notes = this.targets();
    if (!notes.length) return;
    fn(notes);
    this.commit();
    this.growClip();
    this.app.setStatus(`${msg}: ${notes.length} Note${notes.length === 1 ? '' : 'n'}`);
    this.redraw();
  }

  /** Werkzeug, das neue Noten liefert (Arpeggio, Zerhacken): ersetzt die Zielnoten */
  private replace(fn: (notes: Note[]) => Note[], msg: string): void {
    const c = this.ctx;
    const notes = this.targets();
    if (!c || !notes.length) return;
    const drop = new Set(notes);
    const made = fn(notes);
    c.notes.splice(0, c.notes.length, ...c.notes.filter((n) => !drop.has(n)), ...made);
    if (this.sel.size) this.sel = new Set(made);
    this.commit();
    this.growClip();
    this.app.setStatus(`${msg}: ${made.length} Noten`);
    this.renderBar();
    this.redraw();
  }

  private selectAll(): void {
    const c = this.ctx;
    if (!c) return;
    this.sel = new Set(c.notes);
    this.renderBar();
    this.redraw();
  }

  private transpose(semis: number): void {
    const notes = this.targets();
    if (!notes.length) return;
    const lo = Math.min(...notes.map((n) => n.p)), hi = Math.max(...notes.map((n) => n.p));
    if (lo + semis < 0 || hi + semis > 127) return;
    for (const n of notes) n.p += semis;
    if (notes.length <= 6) this.previewChord(notes);
    this.commit();
    this.redraw();
  }

  private nudge(dir: number): void {
    const notes = this.targets();
    if (!notes.length) return;
    const step = this.prefs.snap === 'AUS' ? PPQ / 16 : this.step;
    if (dir < 0 && Math.min(...notes.map((n) => n.t)) - step < 0) return;
    for (const n of notes) n.t += dir * step;
    this.commit();
    this.growClip();
    this.redraw();
  }

  private copy(): void {
    const notes = this.targets();
    if (!notes.length) return;
    const t0 = Math.min(...notes.map((n) => n.t));
    this.clipboard = notes.map((n) => ({ ...n, t: n.t - t0 }));
    this.app.setStatus(`${notes.length} Noten kopiert`);
  }

  /** Einfügen am Cursor (Playhead im Pattern), sonst am Ende der Noten */
  private paste(): void {
    const c = this.ctx;
    if (!c || !this.clipboard.length) return;
    const cur = secToTicks(this.app.ui.cursor - (c.clip.start - c.clip.offset), this.app.project.bpm);
    const at = this.snapT(cur >= 0 ? cur : notesEnd(c.notes));
    const made = this.clipboard.map((n) => ({ ...n, t: n.t + at }));
    c.notes.push(...made);
    this.sel = new Set(made);
    this.commit();
    this.growClip();
    this.renderBar();
    this.redraw();
  }

  /** Auswahl direkt dahinter kopieren (auf ganze Takte bzw. Raster aufgerundet) */
  private duplicate(): void {
    const c = this.ctx;
    const notes = this.targets();
    if (!c || !notes.length) return;
    const a = Math.min(...notes.map((n) => n.t));
    const b = notesEnd(notes);
    const unit = b - a >= this.barTicks / 2 ? this.barTicks : this.step;
    const len = Math.max(unit, Math.ceil((b - a) / unit - 1e-6) * unit);
    const made = notes.map((n) => ({ ...n, t: n.t + len }));
    c.notes.push(...made);
    this.sel = new Set(made);
    this.commit();
    this.growClip();
    this.renderBar();
    this.redraw();
  }

  private async barAction(act: string, anchor: HTMLElement): Promise<void> {
    const c = this.ctx;
    if (!c) return;
    if (act === 'close') this.close();
    else if (act === 'inst') await instrumentSheet(this.app, c.track.id, () => this.renderBar());
    else if (act === 'play') {
      await this.app.togglePlay();
      this.renderBar();
    } else if (act === 'rec') {
      // Aufnahme in die Spur dieses Clips: schaltet sie dafür scharf
      if (!this.app.engine.recording && !c.track.armed) this.app.toggleArm(c.track.id);
      await this.app.toggleRecord();
      this.renderBar();
    } else if (act === 'loop') {
      const r = this.clipRange(c.clip);
      const on = this.bar.querySelector('.pr-loop')!.classList.contains('on');
      this.app.loopRange(on ? null : r);
      if (!on && !this.app.engine.playing) this.app.locate(r.start);
      this.renderBar();
    } else if (act === 'ghost') {
      this.prefs.ghost = !this.prefs.ghost;
      this.savePrefs();
      this.renderBar();
      this.redraw();
    } else if (act === 'snap') {
      const v = await popupMenu(anchor, SNAP_VALUES.map((s) => ({ label: s === 'AUS' ? 'Aus (frei)' : s, value: s, checked: s === this.prefs.snap })), 'Raster');
      if (v) {
        this.prefs.snap = v;
        this.savePrefs();
        this.renderBar();
        this.redraw();
      }
    } else if (act === 'chord') {
      const v = await popupMenu<string>(anchor, [{ label: 'Aus (einzelne Noten)', value: '', checked: !this.prefs.chord }, ...CHORDS.map((x, i) => ({ label: x.label, value: x.id, checked: x.id === this.prefs.chord, sep: i === 0 }))], 'Akkord-Stempel');
      if (v !== null) {
        this.prefs.chord = v || null;
        this.savePrefs();
        this.renderBar();
      }
    } else if (act === 'scale') {
      await this.scaleMenu(anchor);
    } else if (act === 'tools') {
      await this.toolsMenu(anchor);
    }
  }

  private async scaleMenu(anchor: HTMLElement): Promise<void> {
    const v = await popupMenu<string>(
      anchor,
      [
        ...SCALES.map((s) => ({ label: s.id === 'chrom' ? 'Keine (chromatisch)' : s.label, value: s.id, checked: s.id === this.prefs.scale })),
        { label: `${this.prefs.scaleSnap ? '✓ ' : ''}Noten auf die Tonleiter rasten`, value: 'snap', sep: true, disabled: this.prefs.scale === 'chrom' },
      ],
      'Tonleiter',
    );
    if (v === null) return;
    if (v === 'snap') this.prefs.scaleSnap = !this.prefs.scaleSnap;
    else {
      this.prefs.scale = v;
      if (v !== 'chrom') {
        const k = await popupMenu<number>(anchor, KEY_NAMES.map((n, i) => ({ label: n, value: i, checked: i === this.prefs.key })), 'Grundton');
        if (k !== null) this.prefs.key = k;
      }
    }
    this.savePrefs();
    this.renderBar();
    this.redraw();
  }

  private async toolsMenu(anchor: HTMLElement): Promise<void> {
    const n = this.targets().length;
    const what = this.sel.size ? `${this.sel.size} gewählte` : 'alle';
    const step = this.step;
    type Act = 'q' | 'q50' | 'qe' | 'swing' | 'legato' | 'strumD' | 'strumU' | 'strumW' | 'arpU' | 'arpD' | 'arpUD' | 'arpR' | 'chop' | 'hum' | 'humS' | 'rev' | 'flip' | 'up1' | 'dn1' | 'up12' | 'dn12' | 'dup' | 'all' | 'slide' | 'mute' | 'del' | 'fit' | 'vel';
    const items: { label: string; value: Act; sep?: boolean; disabled?: boolean }[] = [
      { label: `Quantisieren (${this.prefs.snap})`, value: 'q', disabled: !n },
      { label: 'Quantisieren 50 %', value: 'q50', disabled: !n },
      { label: 'Quantisieren mit Länge', value: 'qe', disabled: !n },
      { label: 'Swing 50 %', value: 'swing', disabled: !n },
      { label: 'Legato (bis zur nächsten Note)', value: 'legato', sep: true, disabled: !n },
      { label: 'Strum ↓ (tief nach hoch)', value: 'strumD', disabled: !n },
      { label: 'Strum ↑ (hoch nach tief)', value: 'strumU', disabled: !n },
      { label: 'Strum weit ↓', value: 'strumW', disabled: !n },
      { label: 'Arpeggio ↑', value: 'arpU', sep: true, disabled: !n },
      { label: 'Arpeggio ↓', value: 'arpD', disabled: !n },
      { label: 'Arpeggio ↑↓', value: 'arpUD', disabled: !n },
      { label: 'Arpeggio Zufall', value: 'arpR', disabled: !n },
      { label: `Zerhacken (${this.prefs.snap})`, value: 'chop', disabled: !n },
      { label: 'Humanisieren leicht', value: 'hum', sep: true, disabled: !n },
      { label: 'Humanisieren stark', value: 'humS', disabled: !n },
      { label: 'Velocity alle gleich (wie erste)', value: 'vel', disabled: !n },
      { label: 'Umkehren (rückwärts)', value: 'rev', disabled: !n },
      { label: 'Spiegeln (Tonhöhe)', value: 'flip', disabled: !n },
      { label: '+1 Halbton  (↑)', value: 'up1', sep: true, disabled: !n },
      { label: '−1 Halbton  (↓)', value: 'dn1', disabled: !n },
      { label: '+1 Oktave  (Shift ↑)', value: 'up12', disabled: !n },
      { label: '−1 Oktave  (Shift ↓)', value: 'dn12', disabled: !n },
      { label: 'Duplizieren dahinter  (Strg+B)', value: 'dup', sep: true, disabled: !n },
      { label: 'Slide an/aus', value: 'slide', disabled: !this.sel.size },
      { label: 'Stumm an/aus', value: 'mute', disabled: !this.sel.size },
      { label: 'Alles wählen  (Strg+A)', value: 'all' },
      { label: 'Clip-Länge an Noten anpassen', value: 'fit', disabled: !n },
      { label: 'Löschen  (Entf)', value: 'del', sep: true, disabled: !this.sel.size },
    ];
    const v = await popupMenu<Act>(anchor, items, `Bearbeiten: ${what}`);
    if (!v) return;
    const arp = (mode: 'up' | 'down' | 'updown' | 'random') => this.replace((ns) => arpeggiate(ns, step, mode), 'Arpeggio');
    switch (v) {
      case 'q':
        return this.apply((ns) => quantize(ns, step), 'Quantisiert');
      case 'q50':
        return this.apply((ns) => quantize(ns, step, { strength: 0.5 }), 'Quantisiert 50 %');
      case 'qe':
        return this.apply((ns) => quantize(ns, step, { ends: true }), 'Quantisiert');
      case 'swing':
        return this.apply((ns) => quantize(ns, step, { swing: 0.5 }), 'Swing');
      case 'legato':
        return this.apply(legato, 'Legato');
      case 'strumD':
        return this.apply((ns) => strum(ns, PPQ / 24), 'Strum');
      case 'strumU':
        return this.apply((ns) => strum(ns, PPQ / 24, true), 'Strum');
      case 'strumW':
        return this.apply((ns) => strum(ns, PPQ / 8), 'Strum');
      case 'arpU':
        return arp('up');
      case 'arpD':
        return arp('down');
      case 'arpUD':
        return arp('updown');
      case 'arpR':
        return arp('random');
      case 'chop':
        return this.replace((ns) => chop(ns, step), 'Zerhackt');
      case 'hum':
        return this.apply((ns) => humanize(ns, PPQ / 64, 8), 'Humanisiert');
      case 'humS':
        return this.apply((ns) => humanize(ns, PPQ / 24, 20), 'Humanisiert');
      case 'vel':
        return this.apply((ns) => ns.forEach((x) => (x.v = ns[0].v)), 'Velocity');
      case 'rev':
        return this.apply(reverse, 'Umgekehrt');
      case 'flip':
        return this.apply(flip, 'Gespiegelt');
      case 'up1':
        return this.transpose(1);
      case 'dn1':
        return this.transpose(-1);
      case 'up12':
        return this.transpose(12);
      case 'dn12':
        return this.transpose(-12);
      case 'dup':
        return this.duplicate();
      case 'all':
        return this.selectAll();
      case 'slide': {
        const on = [...this.sel].some((x) => !x.s);
        return this.apply((ns) => ns.forEach((x) => (on ? (x.s = 1) : delete x.s)), on ? 'Slide an' : 'Slide aus');
      }
      case 'mute': {
        const on = [...this.sel].some((x) => !x.m);
        return this.apply((ns) => ns.forEach((x) => (on ? (x.m = 1) : delete x.m)), on ? 'Stumm' : 'Wieder hörbar');
      }
      case 'fit':
        return this.fitClip();
      case 'del':
        return this.deleteNotes([...this.sel]);
    }
  }

  /** Clip genau auf die Noten zuschneiden (auf ganze Takte) */
  private fitClip(): void {
    const c = this.ctx;
    if (!c || !c.notes.length) return;
    const bar = this.barTicks;
    const end = Math.max(bar, Math.ceil(notesEnd(c.notes) / bar - 1e-6) * bar);
    c.clip.duration = Math.max(0.01, ticksToSec(end, this.app.project.bpm) - c.clip.offset);
    this.app.changed(true);
    this.redraw();
  }

  /** Langes Drücken auf eine Note: Eigenschaften ohne Tastatur ändern */
  private async noteMenu(n: Note, anchor: HTMLElement): Promise<void> {
    if (!this.sel.has(n)) this.sel = new Set([n]);
    this.renderBar();
    this.redraw();
    type A = 'v127' | 'v100' | 'v80' | 'v50' | 'v25' | 'slide' | 'mute' | 'dup' | 'del';
    const cur = n.v;
    const v = await popupMenu<A>(
      anchor,
      [
        { label: 'Velocity 127', value: 'v127', checked: cur === 127 },
        { label: 'Velocity 100', value: 'v100', checked: cur === 100 },
        { label: 'Velocity 80', value: 'v80', checked: cur === 80 },
        { label: 'Velocity 50', value: 'v50', checked: cur === 50 },
        { label: 'Velocity 25', value: 'v25', checked: cur === 25 },
        { label: n.s ? 'Slide aus' : 'Slide-Note (gleitet)', value: 'slide', sep: true },
        { label: n.m ? 'Wieder hörbar' : 'Stumm', value: 'mute' },
        { label: 'Duplizieren dahinter', value: 'dup' },
        { label: 'Löschen', value: 'del', sep: true },
      ],
      `${noteName(n.p)} · ${this.sel.size > 1 ? `${this.sel.size} Noten` : 'Note'}`,
    );
    if (!v) return;
    const notes = [...this.sel];
    if (v.startsWith('v')) {
      const vel = Number(v.slice(1));
      for (const x of notes) x.v = vel;
      this.lastVel = vel;
      this.commit();
    } else if (v === 'slide') {
      const on = !n.s;
      for (const x of notes) if (on) x.s = 1;
      else delete x.s;
      this.commit();
    } else if (v === 'mute') {
      const on = !n.m;
      for (const x of notes) if (on) x.m = 1;
      else delete x.m;
      this.commit();
    } else if (v === 'dup') this.duplicate();
    else if (v === 'del') this.deleteNotes(notes);
    this.redraw();
  }
}

function fmtLen(d: number): string {
  const q = d / PPQ;
  if (Math.abs(q * 4 - Math.round(q * 4)) < 1e-6) return `${Math.round(q * 4)}/16`;
  return `${q.toFixed(2)} ♩`;
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  if (typeof g.roundRect === 'function') g.roundRect(x, y, w, h, Math.max(0, Math.min(r, w / 2, h / 2)));
  else g.rect(x, y, w, h);
}

/** Zwei #rrggbb-Farben mischen (k = Anteil von b) */
function mix(a: string, b: string, k: number): string {
  const pa = hex(a), pb = hex(b);
  const c = pa.map((v, i) => Math.round(v + (pb[i] - v) * k));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function hex(c: string): number[] {
  let h = c.replace('#', '');
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
}
