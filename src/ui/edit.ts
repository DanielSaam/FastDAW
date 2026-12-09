// Edit-Fenster: Spurköpfe links, Timeline mit Clips rechts.
// Touch-Gesten: ein Finger verschiebt Clips (Grabber) bzw. scrollt, zwei Finger zoomen (Pinch).
import type { App } from '../app';
import type { Clip, Track } from '../model';
import { LedMeter } from './controls';
import { getPeaks, peakColumns } from '../audio/peaks';
import { type Marker, type Section, SECTION_PRESETS, markerNear, normalizeRange, sectionAt } from '../timeline';
import { DELETE, renameDialog } from './rename';
import { confirmRemoveTrack } from './confirm';
import { activeUnits } from '../fx/registry';
import { AUTO_MODE_LABEL, type AutoParam, insertPoint, staticValue, valueAt } from '../automation';
import { VIEW_SHORT, chooseMode, chooseView, drawLane, laneValue, laneY } from './automation';

/** Spurkopf; etwas breiter seit Track View und Automationsmodus darin sitzen */
const HEADER_W = 172;
/** Marker-Lineal (Marker + Abschnitte) oben, darunter Takte mit Loop-Bereich */
const MARK_H = 20;
const RULER_H = 46;
/** Fangbereich (px) für Marker und Loop-Enden beim Antippen */
const HIT_PX = 16;
const LONG_PRESS_MS = 550;
const MIN_PX = 4;
const MAX_PX = 400;
/** Breite einer Wellenform-Kachel in CSS-Pixeln */
const TILE = 512;
/** Fangbereich (px) für Breakpoints und für die Automationslinie */
const AUTO_HIT = 18;
const LINE_HIT = 10;

export class EditWindow {
  readonly el: HTMLElement;
  private scroller: HTMLElement;
  private content: HTMLElement;
  private ruler: HTMLCanvasElement;
  private lanes: HTMLElement;
  private playhead: HTMLElement;
  private cursorLine: HTMLElement;
  private loopShade: HTMLElement;
  private corner: HTMLElement;
  /** Öffnet die Memory-Locations-Liste (setzt main.ts) */
  onLocations: () => void = () => {};
  /** Öffnet das FX-Rack einer Spur */
  onFx: (trackId: string) => void = () => {};
  private meters = new Map<string, LedMeter>();
  private trackH = 78;
  private scrollToEnd = false;
  private tileCache = new Map<string, HTMLCanvasElement>();
  private tileFrame: number | null = null;

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'edit-window';
    this.scroller = document.createElement('div');
    this.scroller.className = 'edit-scroller';
    this.content = document.createElement('div');
    this.content.className = 'edit-content';
    this.ruler = document.createElement('canvas');
    this.ruler.className = 'ruler';
    this.lanes = document.createElement('div');
    this.lanes.className = 'lanes';
    this.playhead = document.createElement('div');
    this.playhead.className = 'playhead';
    this.cursorLine = document.createElement('div');
    this.cursorLine.className = 'edit-cursor';
    this.loopShade = document.createElement('div');
    this.loopShade.className = 'loop-shade';
    const corner = document.createElement('div');
    corner.className = 'ruler-corner';
    // Wie die Lineal-Namen links in Pro Tools, hier mit den Tasten für die Timeline
    corner.innerHTML = `
      <div class="rc-row rc-markers">
        <span class="rc-label">MARKER</span>
        <button class="rc-btn" data-act="marker" title="Marker an der aktuellen Position setzen" aria-label="Marker setzen">+</button>
        <button class="rc-btn" data-act="locs" title="Memory Locations" aria-label="Memory Locations">☰</button>
      </div>
      <div class="rc-row rc-bars">
        <button class="rc-btn rc-loop" data-act="loop" title="Loop Playback">LOOP</button>
        <button class="rc-btn rc-punch" data-act="punch" title="Punch-In: nur im Loop-Bereich aufnehmen">PUNCH</button>
      </div>`;
    corner.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'marker') app.addMarker();
      else if (act === 'locs') this.onLocations();
      else if (act === 'loop') app.toggleLoop();
      else if (act === 'punch') app.togglePunch();
    });
    this.corner = corner;
    const rulerRow = document.createElement('div');
    rulerRow.className = 'ruler-row';
    rulerRow.append(corner, this.ruler);
    this.content.append(rulerRow, this.lanes, this.loopShade, this.cursorLine, this.playhead);
    this.scroller.append(this.content);
    this.el.append(this.scroller);
    this.scroller.addEventListener('scroll', () => {
      this.drawRuler();
      this.drawAutomation();
      this.scheduleTiles();
    });
    this.installGestures();
    new ResizeObserver(() => this.render()).observe(this.scroller);
  }

  private get px(): number {
    return this.app.ui.pxPerSec;
  }

  private timeAt(clientX: number): number {
    const r = this.scroller.getBoundingClientRect();
    return Math.max(0, (clientX - r.left - HEADER_W + this.scroller.scrollLeft) / this.px);
  }

  private trackAt(clientY: number): Track | undefined {
    const r = this.lanes.getBoundingClientRect();
    const i = Math.floor((clientY - r.top) / this.trackH);
    return this.app.project.tracks[i];
  }

  render(): void {
    const { project, ui } = this.app;
    const viewW = this.scroller.clientWidth - HEADER_W;
    const total = Math.max((Math.max(60, this.projectEnd() + 30)) * this.px, viewW);
    this.content.style.width = `${HEADER_W + total}px`;
    // Spurhöhe so wählen, dass 4 Spuren den Bildschirm füllen, aber nie zu klein für Finger
    const avail = this.scroller.clientHeight - RULER_H;
    this.trackH = Math.max(64, Math.min(120, Math.floor(avail / Math.max(4, project.tracks.length))));
    this.lanes.innerHTML = '';
    project.tracks.forEach((t, i) => this.lanes.append(this.renderTrack(t, i)));
    const add = document.createElement('button');
    add.className = 'add-track hw-flat';
    add.textContent = '+ Neue Spur';
    add.onclick = () => {
      // Flag vorher setzen: addTrack rendert sofort neu
      this.scrollToEnd = true;
      if (!this.app.addTrack()) this.scrollToEnd = false;
    };
    add.style.width = `${HEADER_W}px`;
    this.lanes.append(add);
    if (this.scrollToEnd) {
      this.scrollToEnd = false;
      // Neue Spur sichtbar machen (bei vielen Spuren liegt sie unterhalb des Bildschirms)
      this.scroller.scrollTop = this.scroller.scrollHeight;
    }
    for (const id of [...this.meters.keys()]) if (!project.tracks.some((t) => t.id === id)) this.meters.delete(id);
    this.updateCursor();
    this.updateTiles(true);
    void ui;
  }

  private zoomTimer: number | null = null;

  /**
   * Schneller Zwischenschritt beim Zoomen: nur Breite und Clip-Positionen anpassen, die
   * vorhandenen Wellenform-Canvases werden per CSS gestreckt. Scharf neu gezeichnet wird
   * erst, wenn die Geste kurz ruht.
   */
  private relayout(): void {
    const viewW = this.scroller.clientWidth - HEADER_W;
    const total = Math.max(Math.max(60, this.projectEnd() + 30) * this.px, viewW);
    this.content.style.width = `${HEADER_W + total}px`;
    const byId = new Map<string, Clip>();
    for (const t of this.app.project.tracks) for (const c of t.clips) byId.set(c.id, c);
    this.lanes.querySelectorAll<HTMLElement>('.clip').forEach((el) => {
      const c = byId.get(el.dataset.clip!);
      if (!c) return;
      el.style.left = `${c.start * this.px}px`;
      el.style.width = `${Math.max(2, c.duration * this.px)}px`;
    });
    this.updateCursor();
    if (this.zoomTimer !== null) clearTimeout(this.zoomTimer);
    this.zoomTimer = window.setTimeout(() => {
      this.zoomTimer = null;
      this.render();
    }, 180);
  }

  private projectEnd(): number {
    const p = this.app.project;
    let end = p.loop?.end ?? 0;
    for (const t of p.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
    for (const m of p.markers) end = Math.max(end, m.time);
    for (const s of p.sections) end = Math.max(end, s.end);
    return end;
  }

  private renderTrack(t: Track, index: number): HTMLElement {
    const { ui } = this.app;
    const row = document.createElement('div');
    row.className = 'track-row' + (ui.selectedTrackId === t.id ? ' selected' : '');
    row.style.height = `${this.trackH}px`;
    row.style.setProperty('--c', t.color);
    row.dataset.track = t.id;

    const head = document.createElement('div');
    head.className = 'track-head';
    head.style.width = `${HEADER_W}px`;
    const meter = this.meters.get(t.id) ?? new LedMeter();
    this.meters.set(t.id, meter);
    const view = ui.autoView[t.id];
    const muted = this.app.liveValue(t, 'mute') >= 0.5;
    head.innerHTML = `<div class="th-color"></div>
      <div class="th-main">
        <div class="th-top">
          <div class="th-name"><b>${index + 1}</b> ${escapeHtml(t.name)}</div>
          <button class="th-view ${view ? 'on' : ''}" data-act="view" title="Track View: Clips oder Automation">${VIEW_SHORT[view ?? 'clips']}</button>
          <button class="mini del" data-act="del" title="Spur löschen">✕</button>
        </div>
        <div class="th-btns">
          <button class="mini rec ${t.armed ? 'on' : ''}" data-act="rec">R</button>
          <button class="mini solo ${t.solo ? 'on' : ''}" data-act="solo">S</button>
          <button class="mini mute ${muted ? 'on' : ''}" data-act="mute">M</button>
          <button class="mini fx ${activeUnits(t.fx) ? 'on' : ''}" data-act="fx" title="FX-Rack">FX</button>
          <button class="th-auto auto-${t.auto.mode}" data-act="auto" title="Automationsmodus">${AUTO_MODE_LABEL[t.auto.mode]}</button>
        </div>
      </div>`;
    head.append(meter.el);
    head.addEventListener('pointerdown', (e) => e.stopPropagation());
    head.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'rec') this.app.toggleArm(t.id);
      else if (act === 'solo') {
        t.solo = !t.solo;
        this.app.changed(true);
      } else if (act === 'mute') {
        if (this.app.autoToggleMute(t.id)) return;
        t.mute = !t.mute;
        this.app.changed(true);
      } else if (act === 'view') {
        void chooseView(this.app, e.target as HTMLElement, t.id);
      } else if (act === 'auto') {
        void chooseMode(this.app, e.target as HTMLElement, t.id);
      } else if (act === 'fx') {
        this.onFx(t.id);
      } else if (act === 'del') {
        void confirmRemoveTrack(this.app, t.id);
      } else {
        this.app.ui.selectedTrackId = t.id;
        this.app.emit(true);
      }
    });

    const lane = document.createElement('div');
    lane.className = 'lane';
    for (const c of t.clips) lane.append(this.renderClip(c));
    if (view) {
      // Automationslinie über den (abgedunkelten) Clips, Canvas nur so breit wie der Bildschirm
      lane.classList.add('auto-view');
      const cv = document.createElement('canvas');
      cv.className = 'auto-canvas';
      cv.dataset.track = t.id;
      lane.append(cv);
    }
    row.append(head, lane);
    return row;
  }

  private renderClip(c: Clip): HTMLElement {
    const el = document.createElement('div');
    el.className = 'clip' + (this.app.ui.selectedClipId === c.id ? ' selected' : '');
    el.dataset.clip = c.id;
    el.style.left = `${c.start * this.px}px`;
    el.style.width = `${Math.max(2, c.duration * this.px)}px`;
    const label = document.createElement('div');
    label.className = 'clip-name';
    label.textContent = c.name;
    const wave = document.createElement('div');
    wave.className = 'wave';
    el.append(label, wave);
    return el;
  }

  private scheduleTiles(): void {
    if (this.tileFrame !== null) return;
    this.tileFrame = requestAnimationFrame(() => {
      this.tileFrame = null;
      this.updateTiles(false);
    });
  }

  /**
   * Zeichnet die Wellenform-Kacheln, die im sichtbaren Bereich (plus Rand) liegen, und
   * entfernt weit entfernte. So hängt der Aufwand nur von der Bildschirmbreite ab, nicht
   * von Clip-Länge oder Zoom, und die Wellenform bleibt auch stark hineingezoomt scharf.
   */
  private updateTiles(full: boolean): void {
    const viewW = Math.max(1, this.scroller.clientWidth - HEADER_W);
    const sl = this.scroller.scrollLeft;
    const keepFrom = sl - viewW * 2;
    const keepTo = sl + viewW * 3;
    const drawFrom = sl - viewW * 0.5;
    const drawTo = sl + viewW * 1.5;
    const h = this.trackH - 18;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const byId = new Map<string, Clip>();
    for (const t of this.app.project.tracks) for (const c of t.clips) byId.set(c.id, c);
    const used = new Set<string>();
    this.lanes.querySelectorAll<HTMLElement>('.clip').forEach((el) => {
      const c = byId.get(el.dataset.clip!);
      const wave = el.querySelector<HTMLElement>('.wave');
      const buf = c && this.app.engine.buffers.get(c.bufferId);
      if (!c || !wave || !buf) return;
      const left = c.start * this.px;
      const w = Math.max(1, Math.round(c.duration * this.px));
      const base = `${c.bufferId}|${c.offset.toFixed(4)}|${c.duration.toFixed(4)}|${w}|${h}|`;
      const tiles = Math.ceil(w / TILE);
      const present = new Map<number, HTMLCanvasElement>();
      for (const cv of wave.querySelectorAll('canvas')) present.set(Number(cv.dataset.tile), cv);
      for (let i = 0; i < tiles; i++) {
        const x0 = left + i * TILE;
        const tw = Math.min(TILE, w - i * TILE);
        const key = base + i;
        if (x0 + tw < keepFrom || x0 > keepTo) {
          present.get(i)?.remove();
          this.tileCache.delete(key);
          continue;
        }
        if (present.has(i)) {
          used.add(key);
          continue;
        }
        if (x0 + tw < drawFrom || x0 > drawTo) continue;
        let cv = this.tileCache.get(key);
        if (!cv) {
          cv = this.drawTile(c, buf, i * TILE, tw, w, h, dpr);
          cv.dataset.tile = String(i);
          // Prozentangaben, damit die Kacheln beim Pinch-Zoom mit dem Clip mitskalieren
          cv.style.left = `${((i * TILE) / w) * 100}%`;
          cv.style.width = `${(tw / w) * 100}%`;
          this.tileCache.set(key, cv);
        }
        used.add(key);
        wave.append(cv);
      }
    });
    if (full) for (const k of [...this.tileCache.keys()]) if (!used.has(k)) this.tileCache.delete(k);
  }

  private drawTile(c: Clip, buf: AudioBuffer, x0: number, tw: number, w: number, h: number, dpr: number): HTMLCanvasElement {
    const cv = document.createElement('canvas');
    const W = Math.max(1, Math.round(tw * dpr));
    const H = Math.max(1, Math.round(h * dpr));
    cv.width = W;
    cv.height = H;
    const g = cv.getContext('2d')!;
    const sr = buf.sampleRate;
    const spp = (c.duration * sr) / (w * dpr);
    const cols = peakColumns(getPeaks(c.bufferId, buf), c.offset * sr + x0 * dpr * spp, spp, W);
    const mid = H / 2;
    g.fillStyle = 'rgba(10,20,10,0.85)';
    for (let x = 0; x < W; x++) {
      const lo = cols[x * 2], hi = cols[x * 2 + 1];
      g.fillRect(x, mid - hi * mid, 1, Math.max(1, (hi - lo) * mid));
    }
    return cv;
  }

  /** Punkt, der gerade gezogen wird (hervorgehoben, mit Wert) */
  private autoActive: { trackId: string; index: number } | null = null;

  /** Zeichnet die sichtbaren Automationslinien (Canvas folgt dem Scrollen). */
  drawAutomation(): void {
    const w = this.scroller.clientWidth - HEADER_W;
    if (w <= 0) return;
    const sl = this.scroller.scrollLeft;
    const top = this.scroller.scrollTop, bottom = top + this.scroller.clientHeight;
    this.lanes.querySelectorAll<HTMLCanvasElement>('canvas.auto-canvas').forEach((cv) => {
      const t = this.app.track(cv.dataset.track!);
      const param = t && this.app.ui.autoView[t.id];
      const row = cv.parentElement!.parentElement as HTMLElement;
      if (!t || !param) return;
      if (row.offsetTop + row.offsetHeight < top || row.offsetTop > bottom) return;
      cv.style.left = `${sl}px`;
      let writing = this.app.writingPoints(t.id, param);
      if (writing?.length) {
        const last = writing[writing.length - 1];
        writing = [...writing, { t: Math.max(last.t, this.app.position), v: last.v }];
      }
      drawLane(cv, w, this.trackH - 1, {
        lane: t.auto[param],
        param,
        mode: t.auto.mode,
        fallback: staticValue(t, param),
        px: this.px,
        t0: sl / this.px,
        color: t.color,
        writing,
        active: this.autoActive?.trackId === t.id ? this.autoActive.index : null,
      });
    });
  }

  private drawRuler(): void {
    const { project } = this.app;
    const dpr = window.devicePixelRatio || 1;
    const w = this.scroller.clientWidth - HEADER_W;
    if (w <= 0) return;
    const cv = this.ruler;
    cv.style.width = `${w}px`;
    cv.style.height = `${RULER_H}px`;
    cv.width = w * dpr;
    cv.height = RULER_H * dpr;
    cv.style.left = `${this.scroller.scrollLeft + HEADER_W}px`;
    const g = cv.getContext('2d')!;
    g.scale(dpr, dpr);
    const sl = this.scroller.scrollLeft;
    const X = (t: number) => t * this.px - sl;

    // --- Marker-Lineal: Abschnitte als farbige Balken, Marker als gelbe Fähnchen ---
    const mg = g.createLinearGradient(0, 0, 0, MARK_H);
    mg.addColorStop(0, '#b4b4b0');
    mg.addColorStop(1, '#a3a39f');
    g.fillStyle = mg;
    g.fillRect(0, 0, w, MARK_H);
    g.font = 'bold 10px Tahoma, Verdana, sans-serif';
    g.textBaseline = 'middle';
    for (const s of project.sections) {
      const x0 = X(s.start), x1 = X(s.end);
      if (x1 < 0 || x0 > w) continue;
      g.fillStyle = s.color;
      g.fillRect(x0, 2, x1 - x0, MARK_H - 4);
      g.fillStyle = 'rgba(255,255,255,0.35)';
      g.fillRect(x0, 2, x1 - x0, 1);
      g.fillStyle = 'rgba(0,0,0,0.55)';
      g.fillRect(x0, 2, 1, MARK_H - 4);
      g.save();
      g.beginPath();
      g.rect(Math.max(0, x0) + 3, 0, Math.max(0, x1 - Math.max(0, x0) - 6), MARK_H);
      g.clip();
      g.fillStyle = '#fff';
      g.fillText(s.name.toUpperCase(), Math.max(0, x0) + 4, MARK_H / 2 + 0.5);
      g.restore();
    }
    const markers = [...project.markers].sort((a, b) => a.time - b.time);
    markers.forEach((m, i) => {
      const x = Math.round(X(m.time));
      const next = markers[i + 1] ? X(markers[i + 1].time) : w + 200;
      if (next < -10 || x > w + 10) return;
      // Fähnchen: gelbes Rechteck mit Spitze nach unten, wie die Marker in Pro Tools
      g.fillStyle = '#f3d23b';
      g.strokeStyle = '#3a3000';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(x - 5, 2.5);
      g.lineTo(x + 5, 2.5);
      g.lineTo(x + 5, MARK_H - 8);
      g.lineTo(x, MARK_H - 2.5);
      g.lineTo(x - 5, MARK_H - 8);
      g.closePath();
      g.fill();
      g.stroke();
      g.save();
      g.beginPath();
      g.rect(x + 7, 0, Math.max(0, next - x - 10), MARK_H);
      g.clip();
      g.fillStyle = 'rgba(243,210,59,0.9)';
      const tw = g.measureText(m.name).width;
      g.fillRect(x + 6, 4, tw + 6, MARK_H - 8);
      g.fillStyle = '#1b1600';
      g.fillText(m.name, x + 9, MARK_H / 2 + 0.5);
      g.restore();
    });
    g.fillStyle = '#6d6d6a';
    g.fillRect(0, MARK_H - 1, w, 1);

    // --- Takt-Lineal ---
    const top = MARK_H;
    const h = RULER_H - MARK_H;
    g.fillStyle = '#c9c9c4';
    g.fillRect(0, top, w, h);
    const loop = project.loop;
    if (loop) {
      const x0 = X(loop.start), x1 = X(loop.end);
      const col = this.loopColor();
      g.fillStyle = col + '33';
      g.fillRect(x0, top, x1 - x0, h);
      g.fillStyle = col;
      g.fillRect(x0, top + 1, x1 - x0, 5);
      // Griffe an den Enden (Dreiecke, wie die Auswahl-Marker im Lineal)
      g.beginPath();
      g.moveTo(x0, top);
      g.lineTo(x0 + 9, top);
      g.lineTo(x0, top + 12);
      g.closePath();
      g.moveTo(x1, top);
      g.lineTo(x1 - 9, top);
      g.lineTo(x1, top + 12);
      g.closePath();
      g.fill();
      g.fillRect(Math.round(x0), top, 1, h);
      g.fillRect(Math.round(x1) - 1, top, 1, h);
    }
    const beat = 60 / project.bpm;
    const bar = beat * project.beatsPerBar;
    // Taktlabels ausdünnen, wenn weit herausgezoomt
    let every = 1;
    while (bar * this.px * every < 44) every *= 2;
    const firstBar = Math.floor(sl / this.px / bar);
    const lastBar = Math.ceil((sl + w) / this.px / bar);
    g.font = '11px "Courier New", monospace';
    g.textBaseline = 'top';
    for (let b = firstBar; b <= lastBar; b++) {
      const x = b * bar * this.px - sl;
      if (b % every === 0) {
        g.fillStyle = '#222';
        g.fillRect(Math.round(x), top + 7, 1, h - 7);
        g.fillText(String(b + 1), x + 3, top + 8);
      }
      if (beat * this.px > 10) {
        g.fillStyle = '#555';
        for (let k = 1; k < project.beatsPerBar; k++) g.fillRect(Math.round(x + k * beat * this.px), RULER_H - 6, 1, 6);
      }
    }
    g.fillStyle = '#888';
    g.fillRect(0, RULER_H - 1, w, 1);
  }

  /** Farbe des Loop-Bereichs: rot bei Punch, grün bei Loop Playback, sonst blau (Auswahl). */
  private loopColor(): string {
    const p = this.app.project;
    return p.punch ? '#c62a1f' : p.loopOn ? '#2c8a2c' : '#3d63b0';
  }

  /** Loop-Bereich über den Spuren, Tasten im Lineal-Eck und Lineal aktualisieren. */
  updateTimeline(): void {
    const p = this.app.project;
    const loop = p.loop;
    this.loopShade.style.display = loop ? 'block' : 'none';
    if (loop) {
      this.loopShade.style.left = `${HEADER_W + loop.start * this.px}px`;
      this.loopShade.style.width = `${(loop.end - loop.start) * this.px}px`;
      this.loopShade.style.setProperty('--lc', this.loopColor());
    }
    this.corner.querySelector('.rc-loop')!.classList.toggle('on', p.loopOn);
    this.corner.querySelector('.rc-punch')!.classList.toggle('on', p.punch);
    this.drawRuler();
    this.drawAutomation();
  }

  updateCursor(): void {
    this.cursorLine.style.left = `${HEADER_W + this.app.ui.cursor * this.px}px`;
    this.updateTimeline();
  }

  /** Wird pro Animationsframe aufgerufen: Playhead, Auto-Scroll, Meter. */
  tick(dt: number): void {
    const e = this.app.engine;
    const playing = e.playing;
    this.playhead.style.display = playing ? 'block' : 'none';
    if (playing) {
      const x = Math.max(0, e.position()) * this.px;
      this.playhead.style.left = `${HEADER_W + x}px`;
      // Seitenweises Mitscrollen ("Page Scroll") wie in klassischen DAWs
      const viewW = this.scroller.clientWidth - HEADER_W;
      if (!this.gestureActive && (x > this.scroller.scrollLeft + viewW - 20 || x < this.scroller.scrollLeft)) {
        this.scroller.scrollLeft = Math.max(0, x - 20);
      }
      if (x + 200 > this.content.clientWidth - HEADER_W) this.content.style.width = `${HEADER_W + x + viewW}px`;
    }
    if (this.app.automationWriting) this.drawAutomation();
    // Nur die Meter der sichtbaren Spuren zeichnen (bei vielen Spuren liegt der Rest außerhalb)
    const tracks = this.app.project.tracks;
    const top = this.scroller.scrollTop;
    const first = Math.max(0, Math.floor(top / this.trackH) - 1);
    const last = Math.min(tracks.length, Math.ceil((top + this.scroller.clientHeight) / this.trackH) + 1);
    for (let i = first; i < last; i++) {
      const t = tracks[i];
      const m = this.meters.get(t.id);
      const a = t.armed && e.micOpen ? e.inputMeter : e.meterFor(t.id) ?? null;
      m?.update(a, dt);
      // M-Taste folgt der Mute-Automation
      if (playing && t.auto.mute.length) {
        const btn = this.lanes.children[i]?.querySelector('.mini.mute');
        btn?.classList.toggle('on', this.app.liveValue(t, 'mute') >= 0.5);
      }
    }
  }

  // ---------- Gesten ----------

  private gestureActive = false;

  private installGestures(): void {
    const pointers = new Map<number, { x: number; y: number }>();
    let mode: 'none' | 'pan' | 'clip' | 'pinch' | 'tap' | 'select' | 'ruler' | 'auto' = 'none';
    /** Breakpoint, der gezogen wird (bzw. Linie, auf der ein neuer entsteht) */
    let ad: (AutoHit & { moved: boolean }) | null = null;
    /** Antippen in einer Automationsspur abseits der Linie: neuer Punkt beim Loslassen */
    let autoTap: AutoHit | null = null;
    let start = { x: 0, y: 0, sl: 0, st: 0 };
    let drag: { clip: Clip; el: HTMLElement; startTime: number; grabTime: number } | null = null;
    let pinch = { dist: 0, px: 0, time: 0, midX: 0, midY: 0, st: 0 };
    /** Was im Lineal angefasst wurde */
    let rul: RulerGrab | null = null;
    let rulMoved = false;
    let longPress: number | null = null;
    /** Langes Drücken im Lineal erkannt, Aktion folgt beim Loslassen */
    let held = false;
    const sc = this.scroller;

    const cancelLongPress = () => {
      if (longPress !== null) clearTimeout(longPress);
      longPress = null;
    };
    const dist = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    const mid = () => {
      const [a, b] = [...pointers.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    };
    /** Laufende Lineal-Geste übernehmen (z. B. wenn ein zweiter Finger zum Zoomen kommt). */
    const commitRuler = () => {
      if (rul && rulMoved) {
        if (rul.kind === 'marker') this.app.changed();
        else if (rul.kind === 'loop') this.app.setLoop(this.app.project.loop, true);
      }
      rul = null;
      rulMoved = false;
    };

    sc.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('.track-head, .add-track, .ruler-corner')) return;
      sc.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.gestureActive = true;
      if (pointers.size === 2) {
        // Zweiter Finger: laufenden Drag abbrechen und in den Pinch-Zoom wechseln
        cancelLongPress();
        if (drag) this.app.emit(true);
        drag = null;
        ad = null;
        autoTap = null;
        this.autoActive = null;
        if (mode === 'select') this.app.setLoop(this.app.project.loop, true);
        commitRuler();
        mode = 'pinch';
        const m = mid();
        pinch = { dist: dist(), px: this.px, time: this.timeAt(m.x), midX: m.x, midY: m.y, st: sc.scrollTop };
        return;
      }
      if (pointers.size > 2) return;
      start = { x: e.clientX, y: e.clientY, sl: sc.scrollLeft, st: sc.scrollTop };
      const r = sc.getBoundingClientRect();
      if (e.clientY - r.top < RULER_H) {
        mode = 'ruler';
        rulMoved = false;
        held = false;
        rul = this.rulerGrab(e.clientX, e.clientY - r.top);
        // Langes Drücken im Marker-Lineal: Marker/Abschnitt bearbeiten bzw. Marker setzen
        const inLoop = rul.kind === 'loopNew' && !!this.app.project.loop && rul.time >= this.app.project.loop.start && rul.time < this.app.project.loop.end;
        if (rul.kind === 'marker' || rul.kind === 'section' || rul.kind === 'markEmpty' || inLoop) {
          // Beim Halten nur vibrieren; der Dialog öffnet erst nach dem Loslassen, sonst würde
          // das Loslassen gleich etwas im Dialog antippen
          longPress = window.setTimeout(() => {
            longPress = null;
            if (mode !== 'ruler' || rulMoved || !rul) return;
            held = true;
            navigator.vibrate?.(15);
          }, LONG_PRESS_MS);
        }
        return;
      }
      // Automationsspur mit Grabber: Breakpoints ziehen, auf der Linie neue anlegen
      const hit = this.autoHit(e);
      autoTap = null;
      if (hit && (hit.index !== null || hit.onLine) && !this.app.engine.recording) {
        mode = 'auto';
        ad = { ...hit, moved: false };
        if (hit.index !== null) {
          this.autoActive = { trackId: hit.track.id, index: hit.index };
          this.drawAutomation();
          // Langes Drücken auf einen Punkt löscht ihn
          longPress = window.setTimeout(() => {
            longPress = null;
            if (mode !== 'auto' || !ad || ad.moved || ad.index === null) return;
            ad.track.auto[ad.param].splice(ad.index, 1);
            navigator.vibrate?.(15);
            ad = null;
            this.autoActive = null;
            this.app.changed();
          }, LONG_PRESS_MS);
        }
        return;
      }
      if (hit) autoTap = hit;
      mode = 'tap';
      const clipEl = (e.target as HTMLElement).closest<HTMLElement>('.clip');
      if (clipEl && this.app.ui.tool === 'grab' && !this.app.engine.recording) {
        const found = this.app.findClip(clipEl.dataset.clip!);
        if (found) {
          drag = { clip: found.clip, el: clipEl, startTime: found.clip.start, grabTime: this.timeAt(e.clientX) };
          this.app.ui.selectedClipId = found.clip.id;
          this.app.ui.selectedTrackId = found.track.id;
          this.lanes.querySelectorAll('.clip.selected').forEach((x) => x.classList.remove('selected'));
          clipEl.classList.add('selected');
        }
      }
    });

    sc.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (mode === 'pinch' && pointers.size >= 2) {
        const m = mid();
        const px = Math.min(MAX_PX, Math.max(MIN_PX, (pinch.px * dist()) / pinch.dist));
        if (px !== this.app.ui.pxPerSec) {
          this.app.ui.pxPerSec = px;
          this.relayout();
        }
        const r = sc.getBoundingClientRect();
        sc.scrollLeft = pinch.time * px - (m.x - r.left - HEADER_W);
        sc.scrollTop = pinch.st - (m.y - pinch.midY);
        this.drawRuler();
        return;
      }
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (mode === 'auto') {
        if (!ad || (!ad.moved && Math.hypot(dx, dy) < 6)) return;
        const lane = ad.track.auto[ad.param];
        if (!ad.moved) {
          ad.moved = true;
          cancelLongPress();
          // Auf der Linie angefasst: dort entsteht ein neuer Punkt, der dem Finger folgt
          if (ad.index === null) ad.index = insertPoint(lane, { t: this.app.snap(ad.time), v: ad.lineV });
        }
        const i = ad.index!;
        const lo = lane[i - 1]?.t ?? 0;
        const hi = lane[i + 1]?.t ?? Infinity;
        const t = Math.min(hi, Math.max(lo, this.app.snap(this.timeAt(e.clientX))));
        lane[i] = { t, v: laneValue(ad.param, e.clientY - ad.top, ad.h) };
        this.autoActive = { trackId: ad.track.id, index: i };
        this.app.changed();
        return;
      }
      if (mode === 'ruler' && rul) {
        if (!rulMoved && Math.abs(dx) < 8) return;
        rulMoved = true;
        cancelLongPress();
        this.dragRuler(rul, this.timeAt(e.clientX), start.sl - dx);
        return;
      }
      if (mode === 'tap' && Math.hypot(dx, dy) > 8) {
        // Selector: Ziehen wählt einen Zeitbereich (wird zum Loop-Bereich), Grabber: Clip/Scrollen
        mode = drag ? 'clip' : this.app.ui.tool === 'select' ? 'select' : 'pan';
      }
      if (mode === 'pan') {
        sc.scrollLeft = start.sl - dx;
        sc.scrollTop = start.st - dy;
      } else if (mode === 'select') {
        const a = this.app.snap(this.timeAt(start.x));
        this.app.setLoop(normalizeRange(a, this.app.snap(this.timeAt(e.clientX))), false);
      } else if (mode === 'clip' && drag) {
        const t = this.app.snap(drag.startTime + this.timeAt(e.clientX) - drag.grabTime);
        const target = this.trackAt(e.clientY);
        const before = this.app.findClip(drag.clip.id)?.track;
        this.app.moveClip(drag.clip.id, t, target?.id ?? before!.id);
        drag.el.style.left = `${drag.clip.start * this.px}px`;
        if (target && before && target !== before) {
          // Clip optisch in die neue Spur hängen
          const lane = this.lanes.querySelector(`[data-track="${target.id}"] .lane`);
          lane?.append(drag.el);
        }
      }
    });

    const end = (e: PointerEvent) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      if (sc.hasPointerCapture(e.pointerId)) sc.releasePointerCapture(e.pointerId);
      cancelLongPress();
      if (mode === 'pinch') {
        if (pointers.size === 0) {
          mode = 'none';
          this.gestureActive = false;
        }
        return;
      }
      if (mode === 'ruler') {
        if (rul && !rulMoved && e.type === 'pointerup') {
          const g = rul;
          if (held) window.setTimeout(() => this.holdRuler(g), 60);
          else this.tapRuler(g);
        }
        commitRuler();
      }
      if (mode === 'auto') {
        // Kurz auf die Linie getippt: Punkt auf der Linie setzen
        if (ad && !ad.moved && ad.index === null && e.type === 'pointerup') {
          insertPoint(ad.track.auto[ad.param], { t: this.app.snap(ad.time), v: ad.lineV });
          this.app.changed();
        }
        ad = null;
        this.autoActive = null;
        this.drawAutomation();
      }
      if (mode === 'select') this.app.setLoop(this.app.project.loop, true);
      if (mode === 'tap' && e.type === 'pointerup' && autoTap) {
        // Wie der Grabber in Pro Tools: Tippen in die Automationsspur setzt dort einen Punkt
        const h = autoTap;
        insertPoint(h.track.auto[h.param], { t: this.app.snap(h.time), v: laneValue(h.param, h.y, h.h) });
        this.app.ui.selectedTrackId = h.track.id;
        this.app.changed();
      } else if (mode === 'tap' && e.type === 'pointerup') this.tap(e);
      autoTap = null;
      if (mode === 'clip' && drag) this.app.commitMove(drag.clip.id);
      drag = null;
      mode = 'none';
      this.gestureActive = false;
    };
    sc.addEventListener('pointerup', end);
    // Android: langes Drücken soll kein Kontextmenü öffnen
    sc.addEventListener('contextmenu', (e) => e.preventDefault());
    sc.addEventListener('pointercancel', end);

    // Mausrad: Strg/Pinch-Trackpad zoomt, sonst normales Scrollen
    sc.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        const t = this.timeAt(e.clientX);
        const px = Math.min(MAX_PX, Math.max(MIN_PX, this.px * Math.exp(-e.deltaY / 200)));
        this.app.ui.pxPerSec = px;
        this.relayout();
        const r = sc.getBoundingClientRect();
        sc.scrollLeft = t * px - (e.clientX - r.left - HEADER_W);
      },
      { passive: false },
    );
  }

  /** Was ein Finger in einer Automationsspur anfasst (nur mit dem Grabber). */
  private autoHit(e: PointerEvent): AutoHit | null {
    const laneEl = (e.target as HTMLElement).closest<HTMLElement>('.lane.auto-view');
    if (!laneEl || this.app.ui.tool !== 'grab') return null;
    const track = this.app.track((laneEl.parentElement as HTMLElement).dataset.track ?? null);
    const param = track && this.app.ui.autoView[track.id];
    if (!track || !param) return null;
    const r = laneEl.getBoundingClientRect();
    const h = this.trackH - 1;
    const y = e.clientY - r.top;
    const time = this.timeAt(e.clientX);
    const lane = track.auto[param];
    let index: number | null = null;
    let best = AUTO_HIT;
    lane.forEach((p, i) => {
      const d = Math.hypot((p.t - time) * this.px, laneY(param, p.v, h) - y);
      if (d <= best) {
        best = d;
        index = i;
      }
    });
    const lineV = valueAt(lane, time, param, staticValue(track, param));
    const onLine = Math.abs(laneY(param, lineV, h) - y) <= LINE_HIT;
    return { track, param, index, time, y, h, top: r.top, lineV, onLine };
  }

  /** Bestimmt, was ein Finger im Lineal anfasst. y relativ zur Oberkante des Lineals. */
  private rulerGrab(clientX: number, y: number): RulerGrab {
    const p = this.app.project;
    const t = this.timeAt(clientX);
    const tol = HIT_PX / this.px;
    if (y < MARK_H) {
      const m = markerNear(p.markers, t, tol);
      if (m) return { kind: 'marker', marker: m, offset: t - m.time, time: t };
      const s = sectionAt(p.sections, t);
      if (s) return { kind: 'section', section: s, time: t };
      return { kind: 'markEmpty', time: t };
    }
    const loop = p.loop;
    if (loop) {
      const dS = Math.abs(t - loop.start), dE = Math.abs(t - loop.end);
      // Das nähere Ende gewinnt; bei sehr kurzem Loop zählt die Seite, auf der man tippt
      if (Math.min(dS, dE) <= tol) {
        const edge = dS < dE || (dS === dE && t < loop.start) ? 'start' : 'end';
        return { kind: 'loop', anchor: edge === 'start' ? loop.end : loop.start, time: t };
      }
    }
    return { kind: 'loopNew', time: t };
  }

  /** Ziehen im Lineal: Marker verschieben, Loop-Enden ziehen oder neuen Bereich aufziehen. */
  private dragRuler(g: RulerGrab, t: number, panTo: number): void {
    const app = this.app;
    if (g.kind === 'marker') {
      g.marker.time = Math.max(0, app.snap(t - g.offset));
      this.drawRuler();
    } else if (g.kind === 'loop') {
      app.setLoop(normalizeRange(g.anchor, app.snap(t)), false);
    } else if (g.kind === 'loopNew') {
      const anchor = app.snap(g.time);
      const r = normalizeRange(anchor, app.snap(t));
      if (r) {
        // Ab jetzt wie ein Loop-Ende weiterziehen
        Object.assign(g, { kind: 'loop', anchor });
        app.setLoop(r, false);
      }
    } else {
      // Abschnitte und leere Stellen im Marker-Lineal: scrollen wie im Spurbereich
      this.scroller.scrollLeft = panTo;
    }
  }

  private tapRuler(g: RulerGrab): void {
    if (g.kind === 'marker') this.app.locate(g.marker.time);
    else if (g.kind === 'section') this.app.selectSection(g.section);
    else this.app.locate(this.app.snap(g.time));
  }

  /** Langes Drücken: Marker/Abschnitt bearbeiten, Marker setzen oder Abschnitt aus dem Loop. */
  private holdRuler(g: RulerGrab): void {
    if (g.kind === 'marker') void this.editMarker(g.marker);
    else if (g.kind === 'section') void this.editSection(g.section);
    else if (g.kind === 'markEmpty') this.app.addMarker(g.time);
    else void this.newSection();
  }

  private async editMarker(m: Marker): Promise<void> {
    const v = await renameDialog('Marker umbenennen', m.name, { maxLength: 24, deletable: true, mixedCase: true });
    if (v === DELETE) this.app.removeMarker(m.id);
    else if (v) {
      m.name = v;
      this.app.changed();
    }
  }

  private async editSection(s: Section): Promise<void> {
    const v = await renameDialog('Abschnitt umbenennen', s.name, { maxLength: 24, deletable: true, mixedCase: true });
    if (v === DELETE) this.app.removeSection(s.id);
    else if (v) {
      s.name = v;
      this.app.changed();
    }
  }

  /** Langes Drücken auf den Loop-Bereich: daraus einen Abschnitt machen. */
  private async newSection(): Promise<void> {
    const name = await renameDialog('Abschnitt aus Loop-Bereich', '', { maxLength: 24, presets: SECTION_PRESETS, mixedCase: true });
    if (typeof name === 'string') this.app.addSection(name);
  }

  private tap(e: PointerEvent): void {
    const target = e.target as HTMLElement;
    const t = this.app.snap(this.timeAt(e.clientX));
    const track = this.trackAt(e.clientY);
    const clipEl = target.closest<HTMLElement>('.clip');
    this.app.ui.selectedClipId = clipEl?.dataset.clip ?? null;
    if (track) this.app.ui.selectedTrackId = track.id;
    this.app.locate(t);
    this.app.emit(true);
  }

  zoom(factor: number): void {
    const sc = this.scroller;
    const centerT = (sc.scrollLeft + (sc.clientWidth - HEADER_W) / 2) / this.px;
    this.app.ui.pxPerSec = Math.min(MAX_PX, Math.max(MIN_PX, this.px * factor));
    this.render();
    sc.scrollLeft = centerT * this.px - (sc.clientWidth - HEADER_W) / 2;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

interface AutoHit {
  track: Track;
  param: AutoParam;
  /** Breakpoint unter dem Finger */
  index: number | null;
  time: number;
  /** y innerhalb der Spur, Spurhöhe, Oberkante (Bildschirm) */
  y: number;
  h: number;
  top: number;
  /** Wert der Linie an dieser Stelle und ob der Finger sie trifft */
  lineV: number;
  onLine: boolean;
}

type RulerGrab =
  | { kind: 'marker'; marker: Marker; offset: number; time: number }
  | { kind: 'section'; section: Section; time: number }
  | { kind: 'markEmpty'; time: number }
  /** anchor = das feste Ende, das andere folgt dem Finger */
  | { kind: 'loop'; anchor: number; time: number }
  | { kind: 'loopNew'; time: number };
