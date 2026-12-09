// Edit-Fenster: Spurköpfe links, Timeline mit Clips rechts.
// Touch-Gesten: ein Finger verschiebt Clips (Grabber) bzw. scrollt, zwei Finger zoomen (Pinch).
import type { App } from '../app';
import type { Clip, Track } from '../model';
import { LedMeter } from './controls';
import { getPeaks, peakColumns } from '../audio/peaks';

const HEADER_W = 156;
const RULER_H = 34;
const MIN_PX = 4;
const MAX_PX = 400;
/** Breite einer Wellenform-Kachel in CSS-Pixeln */
const TILE = 512;

export class EditWindow {
  readonly el: HTMLElement;
  private scroller: HTMLElement;
  private content: HTMLElement;
  private ruler: HTMLCanvasElement;
  private lanes: HTMLElement;
  private playhead: HTMLElement;
  private cursorLine: HTMLElement;
  private meters = new Map<string, LedMeter>();
  private trackH = 78;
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
    const corner = document.createElement('div');
    corner.className = 'ruler-corner';
    corner.innerHTML = '<span>BARS|BEATS</span>';
    const rulerRow = document.createElement('div');
    rulerRow.className = 'ruler-row';
    rulerRow.append(corner, this.ruler);
    this.content.append(rulerRow, this.lanes, this.cursorLine, this.playhead);
    this.scroller.append(this.content);
    this.el.append(this.scroller);
    this.scroller.addEventListener('scroll', () => {
      this.drawRuler();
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
    add.onclick = () => this.app.addTrack();
    add.style.width = `${HEADER_W}px`;
    this.lanes.append(add);
    for (const id of [...this.meters.keys()]) if (!project.tracks.some((t) => t.id === id)) this.meters.delete(id);
    this.updateCursor();
    this.drawRuler();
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
    let end = 0;
    for (const t of this.app.project.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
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
    head.innerHTML = `<div class="th-color"></div>
      <div class="th-main">
        <div class="th-name"><b>${index + 1}</b> ${escapeHtml(t.name)}</div>
        <div class="th-btns">
          <button class="mini rec ${t.armed ? 'on' : ''}" data-act="rec">R</button>
          <button class="mini solo ${t.solo ? 'on' : ''}" data-act="solo">S</button>
          <button class="mini mute ${t.mute ? 'on' : ''}" data-act="mute">M</button>
          <button class="mini del" data-act="del" title="Spur löschen">✕</button>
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
        t.mute = !t.mute;
        this.app.changed(true);
      } else if (act === 'del') {
        if (t.clips.length === 0 || confirm(`Spur "${t.name}" mit allen Clips löschen?`)) this.app.removeTrack(t.id);
      } else {
        this.app.ui.selectedTrackId = t.id;
        this.app.emit(true);
      }
    });

    const lane = document.createElement('div');
    lane.className = 'lane';
    for (const c of t.clips) lane.append(this.renderClip(c));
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
    g.fillStyle = '#c9c9c4';
    g.fillRect(0, 0, w, RULER_H);
    const beat = 60 / project.bpm;
    const bar = beat * project.beatsPerBar;
    const sl = this.scroller.scrollLeft;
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
        g.fillRect(Math.round(x), 4, 1, RULER_H - 4);
        g.fillText(String(b + 1), x + 3, 4);
      }
      if (beat * this.px > 10) {
        g.fillStyle = '#555';
        for (let k = 1; k < project.beatsPerBar; k++) g.fillRect(Math.round(x + k * beat * this.px), RULER_H - 8, 1, 8);
      }
    }
    g.fillStyle = '#888';
    g.fillRect(0, RULER_H - 1, w, 1);
  }

  updateCursor(): void {
    this.cursorLine.style.left = `${HEADER_W + this.app.ui.cursor * this.px}px`;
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
    for (const t of this.app.project.tracks) {
      const m = this.meters.get(t.id);
      const a = t.armed && e.micOpen ? e.inputMeter : e.meterFor(t.id) ?? null;
      m?.update(a, dt);
    }
  }

  // ---------- Gesten ----------

  private gestureActive = false;

  private installGestures(): void {
    const pointers = new Map<number, { x: number; y: number }>();
    let mode: 'none' | 'pan' | 'clip' | 'pinch' | 'tap' = 'none';
    let start = { x: 0, y: 0, sl: 0, st: 0 };
    let drag: { clip: Clip; el: HTMLElement; startTime: number; grabTime: number } | null = null;
    let pinch = { dist: 0, px: 0, time: 0, midX: 0, midY: 0, st: 0 };
    const sc = this.scroller;

    const dist = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    const mid = () => {
      const [a, b] = [...pointers.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    };

    sc.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('.track-head, .add-track')) return;
      sc.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.gestureActive = true;
      if (pointers.size === 2) {
        // Zweiter Finger: laufenden Clip-Drag abbrechen und in den Pinch-Zoom wechseln
        if (drag) this.app.emit(true);
        drag = null;
        mode = 'pinch';
        const m = mid();
        pinch = { dist: dist(), px: this.px, time: this.timeAt(m.x), midX: m.x, midY: m.y, st: sc.scrollTop };
        return;
      }
      if (pointers.size > 2) return;
      start = { x: e.clientX, y: e.clientY, sl: sc.scrollLeft, st: sc.scrollTop };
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
      if (mode === 'tap' && Math.hypot(dx, dy) > 8) mode = drag ? 'clip' : 'pan';
      if (mode === 'pan') {
        sc.scrollLeft = start.sl - dx;
        sc.scrollTop = start.st - dy;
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
      if (mode === 'pinch') {
        if (pointers.size === 0) {
          mode = 'none';
          this.gestureActive = false;
        }
        return;
      }
      if (mode === 'tap' && e.type === 'pointerup') this.tap(e);
      if (mode === 'clip' && drag) this.app.commitMove(drag.clip.id);
      drag = null;
      mode = 'none';
      this.gestureActive = false;
    };
    sc.addEventListener('pointerup', end);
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

  private tap(e: PointerEvent): void {
    const target = e.target as HTMLElement;
    const r = this.scroller.getBoundingClientRect();
    const t = this.app.snap(this.timeAt(e.clientX));
    if (e.clientY - r.top < RULER_H) {
      this.app.locate(t);
      return;
    }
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
