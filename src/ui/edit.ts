// Edit-Fenster: Spurköpfe links, Timeline mit Clips rechts.
// Touch-Gesten: ein Finger verschiebt Clips (Grabber) bzw. scrollt, zwei Finger zoomen (Pinch).
import type { App } from '../app';
import type { Clip, Track } from '../model';
import { type ElementSize, LedMeter, observeSize } from './controls';
import { getPeaks, peakColumns } from '../audio/peaks';
import { type Marker, type Section, SECTION_PRESETS, markerNear, normalizeRange, sectionAt } from '../timeline';
import { DELETE, renameDialog } from './rename';
import { activeUnits } from '../fx/registry';
import { AUTO_MODE_LABEL, type AutoParam, insertPoint, staticValue, valueAt } from '../automation';
import { VIEW_SHORT, chooseMode, chooseView, drawLane, laneValue, laneY } from './automation';
import { type Fades, FADE_LABELS, MIN_FADE, clampGainDb, clipGainDb, fadeGainAt, crossfadeRoom, neighbor, nextShape, overlap, setCrossfade, trackFades } from '../fades';
import { ancestors, dbToGain, folderContents, isInstrument, shownTracks } from '../model';
import { startReorder } from './reorder';
import { folderDialog, groupMenu } from './groups';
import { edgePartner } from '../groups';
import type { ClipLink } from '../app';
import { chooseNewTrack, hiddenMenu, trackMenu } from './trackmenu';
import { GRID_VALUES, type GridLine, formatBBT, gridLines } from '../grid';
import { MAX_REPEAT } from '../clips';
import { warpDialog } from './warp';
import { fmtBpm } from '../warp';
import { notesSig, ticksToSec } from '../midi/notes';
import { type Take, compSegments } from '../takes';
import { isPortrait } from './portrait';
import { INK, GRID_INK, SLIP_INK } from './theme';

/** Spurkopf; etwas breiter seit Track View und Automationsmodus darin sitzen */
/** Breite der Spurköpfe: quer 172 px, im Hochformat schmaler, damit die Zeitachse Platz hat */
const HEADER_W_WIDE = 172;
export const HEADER_W_PORTRAIT = 124;
function headerW(): number {
  return isPortrait() ? HEADER_W_PORTRAIT : HEADER_W_WIDE;
}
/** Marker-Lineal (Marker + Abschnitte) oben, darunter Takte mit Loop-Bereich */
const MARK_H = 20;
const RULER_H = 46;
/** Fangbereich (px) für Marker und Loop-Enden beim Antippen */
const HIT_PX = 16;
const LONG_PRESS_MS = 550;
/** Fangradius (px) der Fade-Griffe um ihre Mitte: Finger bzw. Maus */
const FADE_REACH_TOUCH = 24;
const FADE_REACH_MOUSE = 10;
const MIN_PX = 4;
const MAX_PX = 400;
/** Breite einer Wellenform-Kachel in CSS-Pixeln */
const TILE = 512;
/** Fangbereich (px) für Breakpoints und für die Automationslinie */
const AUTO_HIT = 18;
const LINE_HIT = 10;
/** Höhe einer Take-Spur (Loop-Aufnahme) unter der Spur */
const TAKE_H = 40;

export class EditWindow {
  readonly el: HTMLElement;
  private scroller: HTMLElement;
  private content: HTMLElement;
  private ruler: HTMLCanvasElement;
  private lanes: HTMLElement;
  private playhead: HTMLElement;
  private cursorLine: HTMLElement;
  private loopShade: HTMLElement;
  /** Höhe aller angezeigten Spuren zusammen (px) */
  private tracksH = 0;
  /** Rasterlinien über den Spuren (nur der sichtbare Ausschnitt, wie das Lineal) */
  private gridCanvas: HTMLCanvasElement;
  /** Beim Ziehen eines Clips im Grid-Modus: Rasterlinie, auf der der Clip landet */
  private snapLine: number | null = null;
  private corner: HTMLElement;
  /** Öffnet die Memory-Locations-Liste (setzt main.ts) */
  onLocations: () => void = () => {};
  /** Dateibrowser auf/zu (setzt main.ts) */
  onFiles: () => void = () => {};

  /** Taste im Lineal-Eck leuchtet, solange der Dateibrowser offen ist */
  setFilesOpen(on: boolean): void {
    this.corner.querySelector('.rc-files')!.classList.toggle('on', on);
  }
  /** Öffnet das FX-Rack einer Spur */
  onFx: (trackId: string) => void = () => {};
  /** MIDI-Clip in der Piano Roll öffnen */
  onPianoRoll: (clipId: string) => void = () => {};
  /** Letztes Antippen einer leeren Instrument-Spur (Doppeltipp legt einen MIDI-Clip an) */
  private lastLaneTap = { time: 0, trackId: '' };
  private meters = new Map<string, LedMeter>();
  private trackH = 78;
  private scrollToEnd = false;
  /** Fertige Kacheln: erst Canvas, dann (sobald kodiert) <img>, siehe freezeTile */
  private tileCache = new Map<string, HTMLElement>();
  private tileFrame: number | null = null;
  /** Clips, die über die Edit-Gruppe mit dem gewählten Clip mitgehen (werden mit markiert) */
  private linkedSel = new Set<string>();
  /**
   * Angezeigte Zeilen von oben nach unten: Spuren und darunter ggf. ihre Take-Spuren. Die Höhen
   * stehen beim Rendern fest, so muss niemand pro Frame das Layout lesen.
   */
  private rows: { track: Track; top: number; h: number; el: HTMLElement; takes: boolean }[] = [];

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
        <button class="rc-btn rc-files" data-act="files" title="Dateibrowser: Samples vorhören und auf Spuren ziehen (Alt+B)" aria-label="Dateibrowser"><svg viewBox="0 0 24 24"><path d="M2 6a2 2 0 012-2h5l2 2h9a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2z"/></svg></button>
      </div>
      <div class="rc-row rc-bars">
        <button class="rc-btn rc-loop" data-act="loop" title="Loop Playback">LOOP</button>
        <button class="rc-btn rc-punch" data-act="punch" title="Punch-In: nur im Loop-Bereich aufnehmen">PUNCH</button>
        <button class="rc-btn rc-grid" data-act="grid" title="Rasterwert (Grid)">1/16</button>
      </div>`;
    corner.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'marker') app.addMarker();
      else if (act === 'locs') this.onLocations();
      else if (act === 'files') this.onFiles();
      else if (act === 'loop') app.toggleLoop();
      else if (act === 'punch') app.togglePunch();
      else if (act === 'grid') this.gridMenu((e.target as HTMLElement).closest('button')!);
    });
    this.corner = corner;
    const rulerRow = document.createElement('div');
    rulerRow.className = 'ruler-row';
    rulerRow.append(corner, this.ruler);
    this.gridCanvas = document.createElement('canvas');
    this.gridCanvas.className = 'grid-lines';
    this.content.append(rulerRow, this.lanes, this.gridCanvas, this.loopShade, this.cursorLine, this.playhead);
    this.scroller.append(this.content);
    this.el.append(this.scroller);
    this.scSize = observeSize(this.scroller);
    this.contentSize = observeSize(this.content);
    this.scroller.addEventListener('scroll', () => {
      this.scrollL = this.scroller.scrollLeft;
      this.scrollT = this.scroller.scrollTop;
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
    return Math.max(0, (clientX - r.left - headerW() + this.scroller.scrollLeft) / this.px);
  }

  private trackAt(clientY: number): Track | undefined {
    const r = this.lanes.getBoundingClientRect();
    const y = clientY - r.top;
    return this.rows.find((x) => y >= x.top && y < x.top + x.h)?.track;
  }

  private dropBox: HTMLElement | null = null;

  /**
   * Ziel beim Ziehen einer Datei aus dem Dateibrowser (Bildschirmkoordinaten): Spur und Zeit
   * (am Raster), Instrument-Spur = Sample in den Sampler, unter den Spuren = neue Spur.
   * Zeigt dort einen Rahmen in Clip-Größe. null = nicht über den Spuren.
   */
  dropTarget(x: number, y: number, duration: number): { trackId: string | null; start: number; sampler: boolean } | null {
    const r = this.scroller.getBoundingClientRect();
    const lanesTop = r.top + RULER_H;
    if (x < r.left || x > r.right || y < lanesTop || y > r.bottom || this.el.classList.contains('hidden')) {
      this.clearDrop();
      return null;
    }
    // Am Rand: Spuren mitscrollen (der Dateibrowser ruft das beim Halten regelmäßig auf),
    // so erreicht man auch Spuren außerhalb des Bildschirms und den Platz für eine neue Spur
    const edge = 28;
    const sc = this.scroller;
    if (y > r.bottom - edge) sc.scrollTop += 10;
    else if (y < lanesTop + edge && sc.scrollTop > 0) sc.scrollTop -= 10;
    if (x > r.right - edge) sc.scrollLeft += 14;
    else if (x < r.left + headerW() + edge && x > r.left + headerW() && sc.scrollLeft > 0) sc.scrollLeft -= 14;
    const ly = y - lanesTop + this.scroller.scrollTop;
    const row = this.rows.find((w) => ly >= w.top && ly < w.top + w.h);
    let track: Track | null = row?.track ?? null;
    if (track && (track.kind === 'folder' || track.hidden)) track = null;
    const sampler = !!track && isInstrument(track);
    // Über dem Spurkopf: an den Edit-Cursor, sonst an die Fingerposition (mit Grid am Raster)
    const start = x < r.left + headerW() ? this.app.ui.cursor : this.app.snap(this.timeAt(x));
    const top = track ? this.rows.find((w) => w.track === track && !w.takes)!.top : this.tracksH;
    if (!this.dropBox) {
      this.dropBox = document.createElement('div');
      this.dropBox.className = 'drop-box';
      this.content.append(this.dropBox);
    }
    const b = this.dropBox;
    b.classList.toggle('sampler', sampler);
    b.classList.toggle('new-track', !track);
    b.style.top = `${RULER_H + top}px`;
    b.style.height = `${this.trackH}px`;
    if (sampler) {
      b.style.left = `${this.scroller.scrollLeft + headerW()}px`;
      b.style.width = `${Math.max(40, r.width - headerW())}px`;
      b.textContent = `→ SAMPLER ${track!.name}`;
    } else {
      b.style.left = `${headerW() + start * this.px}px`;
      b.style.width = `${Math.max(6, duration * this.px)}px`;
      b.textContent = track ? '' : '+ NEUE SPUR';
    }
    return { trackId: track?.id ?? null, start, sampler };
  }

  clearDrop(): void {
    this.dropBox?.remove();
    this.dropBox = null;
  }

  render(): void {
    const { project, ui } = this.app;
    const viewW = this.scroller.clientWidth - headerW();
    const total = Math.max((Math.max(60, this.projectEnd() + 30)) * this.px, viewW);
    this.content.style.width = `${headerW() + total}px`;
    // Spurhöhe so wählen, dass 4 Spuren den Bildschirm füllen, aber nie zu klein für Finger
    const avail = this.scroller.clientHeight - RULER_H;
    const shown = shownTracks(project);
    this.linkedSel = new Set(this.app.linkedClips(ui.selectedClipId).map((x) => x.clip.id));
    // Hochformat: drei Zeilen im Spurkopf (Name, R/S/M/FX, Ansicht/Automation), dafür mehr Spuren untereinander
    this.trackH = isPortrait()
      ? Math.max(80, Math.min(120, Math.floor(avail / Math.max(6, shown.length))))
      : Math.max(64, Math.min(120, Math.floor(avail / Math.max(4, shown.length))));
    this.lanes.innerHTML = '';
    // Spurnummern zählen wie im Mixer alle sichtbaren Spuren, auch die eingeklappter Ordner
    const numbered = project.tracks.filter((t) => !t.hidden && t.kind !== 'folder');
    this.rows = [];
    let y = 0;
    for (const t of shown) {
      const el = this.renderTrack(t, numbered.indexOf(t));
      this.lanes.append(el);
      this.rows.push({ track: t, top: y, h: this.trackH, el, takes: false });
      y += this.trackH;
      if (this.takesShown(t)) {
        // Take-Spuren der Loop-Aufnahme direkt unter der Spur (wie Playlist-Spuren in Pro Tools)
        const block = this.renderTakes(t);
        this.lanes.append(block);
        const h = t.takes.length * TAKE_H;
        this.rows.push({ track: t, top: y, h, el: block, takes: true });
        y += h;
      }
    }
    // Loop-Bereich, Cursor und Playhead enden an der letzten Spur, nicht über „+ Neue Spur“
    this.tracksH = y;
    this.content.style.setProperty('--tracks-h', `${this.tracksH}px`);
    const add = document.createElement('button');
    add.className = 'add-track hw-flat';
    add.textContent = '+ Neue Spur';
    add.onclick = async () => {
      // Flag vorher setzen: addTrack rendert sofort neu
      this.scrollToEnd = true;
      if (!(await chooseNewTrack(this.app, add))) this.scrollToEnd = false;
    };
    add.style.width = `${headerW()}px`;
    this.lanes.append(add);
    const hidden = project.tracks.filter((t) => t.hidden).length;
    if (hidden) {
      // Ausgeblendete Spuren (z. B. Originale nach Bounce in Place): antippen zum Einblenden
      const hb = document.createElement('button');
      hb.className = 'add-track hidden-tracks hw-flat';
      hb.textContent = `${hidden} ausgeblendet`;
      hb.title = 'Ausgeblendete (inaktive) Spuren wieder einblenden';
      hb.style.width = `${headerW()}px`;
      hb.onclick = () => void hiddenMenu(this.app, hb);
      this.lanes.append(hb);
    }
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
    const viewW = this.scroller.clientWidth - headerW();
    const total = Math.max(Math.max(60, this.projectEnd() + 30) * this.px, viewW);
    this.content.style.width = `${headerW() + total}px`;
    const byId = this.clipsById();
    this.lanes.querySelectorAll<HTMLElement>('.clip, .tclip').forEach((el) => {
      const c = byId.get(el.dataset.clip!);
      if (!c) return;
      el.style.left = `${c.start * this.px}px`;
      el.style.width = `${Math.max(2, c.duration * this.px)}px`;
    });
    this.lanes.querySelectorAll<HTMLElement>('.xfade, .folder-span, .comp-seg').forEach((el) => {
      el.style.left = `${Number(el.dataset.from) * this.px}px`;
      el.style.width = `${Number(el.dataset.len) * this.px}px`;
    });
    this.lanes.querySelectorAll<HTMLElement>('.clip-tools').forEach((el) => {
      el.style.left = `${Number(el.dataset.end) * this.px}px`;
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
    for (const t of p.tracks) for (const c of [...t.clips, ...t.takes]) end = Math.max(end, c.start + c.duration);
    for (const m of p.markers) end = Math.max(end, m.time);
    for (const s of p.sections) end = Math.max(end, s.end);
    return end;
  }

  private renderTrack(t: Track, index: number): HTMLElement {
    const { ui } = this.app;
    const row = document.createElement('div');
    const folder = t.kind === 'folder';
    row.className = 'track-row' + (ui.selectedTrackId === t.id ? ' selected' : '') + (folder ? ' folder-row' : '') + (t.folderId ? ' in-folder' : '');
    row.style.height = `${this.trackH}px`;
    row.style.setProperty('--c', t.color);
    row.dataset.track = t.id;
    // Ordner (auch verschachtelt): je Ebene ein Streifen in der Ordnerfarbe, außen links
    const nest = ancestors(this.app.project.tracks, t).reverse();
    const grip = `${nest.length ? `<div class="th-nest">${nest.map((f) => `<i style="--fc:${f.color}"></i>`).join('')}</div>` : ''}<div class="th-color th-grip" title="Ziehen: Spur verschieben (auch in einen Ordner)" aria-label="Spur verschieben"></div>`;

    const head = document.createElement('div');
    head.className = 'track-head';
    head.style.width = `${headerW()}px`;
    const meter = this.meters.get(t.id) ?? new LedMeter();
    this.meters.set(t.id, meter);
    const view = ui.autoView[t.id];
    const muted = this.app.liveValue(t, 'mute') >= 0.5;
    const g = this.app.group(t.groupId);
    const grp = g ? `<button class="th-grp ${g.on ? '' : 'off'}" data-act="grp" title="Gruppe ${escapeHtml(g.name)}${g.on ? '' : ' (aus)'}">${this.app.groupLetter(t)}</button>` : '';
    if (folder) {
      const n = folderContents(this.app.project, t.id).filter((x) => x.kind !== 'folder').length;
      head.innerHTML = `${grip}
        <div class="th-main">
          <div class="th-top">
            <button class="th-fold" data-act="fold" title="${t.collapsed ? 'Aufklappen' : 'Zuklappen'}" aria-label="${t.collapsed ? 'Ordner aufklappen' : 'Ordner zuklappen'}">${t.collapsed ? '▸' : '▾'}</button>
            ${grp}
            <button class="th-name" data-act="menu" title="${t.bus ? 'Routing-Ordner' : 'Ordner'}: Menü (Bearbeiten, Löschen)">${escapeHtml(t.name)}</button>
            ${t.bus ? `<button class="th-view ${view ? 'on' : ''}" data-act="view" title="Track View: Spurübersicht oder Automation">${VIEW_SHORT[view ?? 'clips']}</button>` : ''}
          </div>
          <div class="th-btns">
            <i class="th-kind" title="${t.bus ? 'Routing-Ordner mit eigenem Kanalzug' : 'Ordner (nur Ordnung)'}">${t.bus ? 'BUS' : 'DIR'}</i>
            <button class="mini solo ${t.solo ? 'on' : ''}" data-act="solo" title="Solo für alle Spuren im Ordner">S</button>
            <button class="mini mute ${muted ? 'on' : ''}" data-act="mute" title="Mute für alle Spuren im Ordner">M</button>
            ${
              t.bus
                ? `<button class="mini fx ${activeUnits(t.fx) ? 'on' : ''}" data-act="fx" title="FX-Rack des Ordners">FX</button>
                   <button class="th-auto auto-${t.auto.mode}" data-act="auto" title="Automationsmodus">${AUTO_MODE_LABEL[t.auto.mode]}</button>`
                : `<button class="th-auto th-members" data-act="members" title="Spuren im Ordner wählen">${n} ${n === 1 ? 'SPUR' : 'SPUREN'}</button>`
            }
          </div>
        </div>`;
    } else {
      head.innerHTML = `${grip}
      <div class="th-main">
        <div class="th-top">
          ${grp}
          <button class="th-name" data-act="menu" title="Spurmenü: Mono/Stereo, Gruppe, Ordner, Bounce in Place, Ausblenden">${grp ? '' : `<b>${index + 1}</b>`} ${escapeHtml(t.name)}</button>
          <button class="th-view ${view ? 'on' : ''}" data-act="view" title="Track View: Clips oder Automation">${VIEW_SHORT[view ?? 'clips']}</button>
        </div>
        <div class="th-btns">
          <button class="mini rec ${t.armed ? 'on' : ''} ${t.armed && !t.instrument && this.app.engine.monitorMode !== 'off' ? 'mon' : ''}" data-act="rec" title="${t.instrument ? 'Scharf schalten: MIDI-Keyboard spielt und nimmt Noten auf' : t.armed && this.app.engine.monitorMode !== 'off' ? 'Scharf, Mithören an (Alt+I)' : 'Aufnahme scharf schalten'}">R</button>
          <button class="mini solo ${t.solo ? 'on' : ''}" data-act="solo">S</button>
          <button class="mini mute ${muted ? 'on' : ''}" data-act="mute">M</button>
          <button class="mini fx ${activeUnits(t.fx) ? 'on' : ''}" data-act="fx" title="FX-Rack">FX</button>
          <button class="th-auto auto-${t.auto.mode}" data-act="auto" title="Automationsmodus">${AUTO_MODE_LABEL[t.auto.mode]}</button>
        </div>
      </div>`;
    }
    // Stereo steht wie an der Konsole am Meter: zwei LED-Ketten und darunter ein aufgedrucktes ST.
    // So bleibt die Namenszeile ganz dem Spurnamen.
    meter.setStereo(!folder && t.stereo);
    const meterBox = document.createElement('div');
    meterBox.className = 'th-meter' + (!folder && t.stereo ? ' stereo' : '');
    meterBox.append(meter.el);
    if (!folder && t.stereo) meterBox.insertAdjacentHTML('beforeend', '<i class="th-st" title="Stereo-Spur">ST</i>');
    head.append(meterBox);
    meter.el.classList.toggle('off', folder && !t.bus);
    head.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      // Griff (Farbstreifen) ziehen: Spur umsortieren
      if ((e.target as HTMLElement).closest('.th-grip') && !this.app.engine.recording) {
        e.preventDefault();
        startReorder(e, {
          app: this.app,
          trackId: t.id,
          axis: 'y',
          scroller: this.scroller,
          items: () => this.rowItems(),
        });
      }
    });
    head.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      const act = btn?.dataset.act;
      if (act === 'rec') this.app.toggleArm(t.id);
      else if (act === 'solo') this.app.toggleSolo(t.id);
      else if (act === 'mute') this.app.toggleMute(t.id);
      else if (act === 'view') {
        void chooseView(this.app, e.target as HTMLElement, t.id);
      } else if (act === 'auto') {
        void chooseMode(this.app, e.target as HTMLElement, t.id);
      } else if (act === 'fx') {
        this.onFx(t.id);
      } else if (act === 'fold') {
        this.app.toggleFolder(t.id);
      } else if (act === 'members') {
        void folderDialog(this.app, t.id);
      } else if (act === 'grp') {
        void groupMenu(this.app, btn!, t.id);
      } else if (act === 'menu') {
        this.app.ui.selectedTrackId = t.id;
        void trackMenu(this.app, e.target as HTMLElement, t.id);
      } else {
        this.app.ui.selectedTrackId = t.id;
        this.app.emit(true);
      }
    });

    const lane = document.createElement('div');
    lane.className = 'lane';
    if (folder) this.fillFolderLane(lane, t);
    else this.fillLane(lane, t);
    row.append(head, lane);
    return row;
  }

  /** Angezeigte Spurzeilen in Reihenfolge (zum Umsortieren) */
  private rowItems(): { track: Track; el: HTMLElement }[] {
    return shownTracks(this.app.project).flatMap((track) => {
      const el = this.lanes.querySelector<HTMLElement>(`[data-track="${track.id}"]`);
      return el ? [{ track, el }] : [];
    });
  }

  /**
   * Spur eines Ordners: Überblick, wo seine Spuren Clips haben (zusammengefasste Bereiche), damit
   * man auch zugeklappt sieht, wo etwas passiert.
   */
  private fillFolderLane(lane: HTMLElement, f: Track): void {
    lane.innerHTML = '';
    lane.classList.add('folder-lane');
    const spans = folderContents(this.app.project, f.id)
      .filter((t) => !t.hidden && t.kind !== 'folder')
      .flatMap((t) => t.clips.map((c) => [c.start, c.start + c.duration] as [number, number]))
      .sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const sp of spans) {
      const last = merged[merged.length - 1];
      if (last && sp[0] <= last[1] + 0.05) last[1] = Math.max(last[1], sp[1]);
      else merged.push([...sp]);
    }
    for (const [a, b] of merged) {
      const el = document.createElement('div');
      el.className = 'folder-span';
      el.dataset.from = String(a);
      el.dataset.len = String(b - a);
      el.style.left = `${a * this.px}px`;
      el.style.width = `${Math.max(2, (b - a) * this.px)}px`;
      lane.append(el);
    }
    // Routing-Ordner: Automation des Kanalzugs (Fader, Pan, Mute, Sends) wie bei einer Spur
    const view = f.bus ? this.app.ui.autoView[f.id] : undefined;
    lane.classList.toggle('auto-view', !!view);
    if (view) {
      const cv = document.createElement('canvas');
      cv.className = 'auto-canvas';
      cv.dataset.track = f.id;
      lane.append(cv);
    }
  }

  /** Clips einer Spur samt Fades und Crossfades zeichnen (spätere Clips liegen oben). */
  private fillLane(lane: HTMLElement, t: Track): void {
    lane.innerHTML = '';
    const fades = trackFades(t.clips);
    const sorted = [...t.clips].sort((a, b) => a.start - b.start);
    // Crossfades: Überlappung zweier Clips als eigenes Kästchen darüber, wie in Pro Tools
    const boxes: HTMLElement[] = [];
    const crossed = new Set<string>();
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length && sorted[j].start < sorted[i].start + sorted[i].duration; j++) {
        const a = sorted[i], b = sorted[j];
        const len = overlap(a, b);
        if (len < MIN_FADE || b.start + b.duration <= a.start + a.duration) continue;
        boxes.push(this.renderXfade(a, b, fades.get(a.id)!, fades.get(b.id)!, len));
        crossed.add(a.id + ':out').add(b.id + ':in');
      }
    }
    for (const c of sorted) lane.append(this.renderClip(c, fades.get(c.id)!, crossed));
    lane.append(...boxes);
    const view = this.app.ui.autoView[t.id];
    lane.classList.toggle('auto-view', !!view);
    if (view) {
      // Automationslinie über den (abgedunkelten) Clips, Canvas nur so breit wie der Bildschirm
      const cv = document.createElement('canvas');
      cv.className = 'auto-canvas';
      cv.dataset.track = t.id;
      lane.append(cv);
    }
    const sel = t.clips.find((c) => c.id === this.app.ui.selectedClipId);
    if (sel && !view && !this.app.engine.recording) lane.append(this.clipTools(sel));
  }

  /** Clips und Takes aller Spuren nach id (für Wellenformen und Zoom) */
  private clipsById(): Map<string, Clip> {
    const byId = new Map<string, Clip>();
    for (const t of this.app.project.tracks) for (const c of t.clips) byId.set(c.id, c);
    for (const t of this.app.project.tracks) for (const c of t.takes) byId.set(c.id, c);
    return byId;
  }

  /** Sind die Take-Spuren dieser Spur aufgeklappt? */
  private takesShown(t: Track): boolean {
    return t.kind !== 'folder' && t.takes.length > 0 && !!this.app.ui.takesOpen[t.id];
  }

  /**
   * Take-Spuren unter einer Spur: je Take eine Zeile mit Wellenform. Was davon gerade im Comp (auf
   * der Spur) liegt, ist hell umrandet. Antippen nimmt den Comp-Abschnitt an dieser Stelle aus
   * diesem Take, Wischen nach links/rechts legt genau den überstrichenen Bereich in den Comp.
   */
  private renderTakes(t: Track): HTMLElement {
    const block = document.createElement('div');
    block.className = 'take-block';
    block.dataset.takesOf = t.id;
    block.style.setProperty('--c', t.color);
    for (const tk of t.takes) block.append(this.renderTakeRow(t, tk));
    return block;
  }

  private renderTakeRow(t: Track, tk: Take): HTMLElement {
    const row = document.createElement('div');
    row.className = 'take-row';
    row.style.height = `${TAKE_H}px`;
    const segs = compSegments(t.clips, tk);
    const inComp = segs.reduce((sum, r) => sum + r.end - r.start, 0);
    const state = inComp >= tk.duration - 0.02 ? 'on' : inComp > 0 ? 'part' : '';
    const head = document.createElement('div');
    head.className = 'take-head';
    head.style.width = `${headerW()}px`;
    head.innerHTML = `<i class="tk-stripe"></i>
      <b class="tk-num ${state}" title="${state === 'on' ? 'Ganz im Comp' : state === 'part' ? 'Teilweise im Comp' : 'Nicht im Comp'}">T${tk.n}</b>
      <span class="tk-name">Take ${tk.n}</span>
      <button class="tk-btn" data-act="use" title="Ganzen Take in den Comp" aria-label="Take ${tk.n} ganz in den Comp">▲</button>
      <button class="tk-btn tk-del" data-act="del" title="Take löschen" aria-label="Take ${tk.n} löschen">✕</button>`;
    head.addEventListener('pointerdown', (e) => e.stopPropagation());
    head.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'use') this.app.compWholeTake(t.id, tk.id);
      else if (act === 'del') this.app.deleteTake(t.id, tk.id);
    });
    const lane = document.createElement('div');
    lane.className = 'take-lane';
    lane.dataset.owner = t.id;
    lane.dataset.take = tk.id;
    const clip = document.createElement('div');
    clip.className = 'tclip';
    clip.dataset.clip = tk.id;
    clip.dataset.h = String(TAKE_H - 6);
    clip.style.left = `${tk.start * this.px}px`;
    clip.style.width = `${Math.max(2, tk.duration * this.px)}px`;
    const wave = document.createElement('div');
    wave.className = 'wave';
    clip.append(wave);
    lane.append(clip);
    for (const r of segs) {
      const seg = document.createElement('div');
      seg.className = 'comp-seg';
      seg.dataset.from = String(r.start);
      seg.dataset.len = String(r.end - r.start);
      seg.style.left = `${r.start * this.px}px`;
      seg.style.width = `${Math.max(2, (r.end - r.start) * this.px)}px`;
      lane.append(seg);
    }
    row.append(head, lane);
    return row;
  }

  /**
   * Kleine Leiste rechts neben dem gewählten Clip: DUP legt eine Kopie direkt dahinter
   * ("Duplicate"), ×N wiederholt ihn mehrfach ("Repeat"). Sitzt außerhalb des Clips, damit sie
   * auch bei sehr kurzen Clips (Hi-Hats) erreichbar bleibt.
   */
  private clipTools(c: Clip): HTMLElement {
    const el = document.createElement('div');
    el.className = 'clip-tools';
    const end = c.start + c.duration;
    el.dataset.end = String(end);
    el.style.left = `${end * this.px}px`;
    el.innerHTML = `<button data-act="dup" title="Duplizieren (Strg+D): Kopie direkt dahinter">DUP</button>
      <button data-act="rep" title="Wiederholen (Alt+R): mehrere Kopien hintereinander">×N</button>
      ${
        c.midi
          ? `<button data-act="notes" class="on" title="Noten in der Piano Roll bearbeiten (oder Clip noch einmal antippen)">NOTEN</button>`
          : `<button data-act="warp" class="${c.warp ? 'on' : ''}" title="Warp: an das Session-Tempo anpassen, ohne die Tonhöhe zu ändern">WARP</button>`
      }`;
    // Eigene Tasten: nicht als Geste im Spurbereich behandeln
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'dup') this.app.duplicateSelected();
      else if (act === 'rep') void this.repeatDialog();
      else if (act === 'warp') void warpDialog(this.app, c.id);
      else if (act === 'notes') this.onPianoRoll(c.id);
    });
    return el;
  }

  /** Fragt, wie oft der gewählte Clip wiederholt werden soll ("Repeat" in Pro Tools). */
  async repeatDialog(): Promise<void> {
    if (!this.app.findClip(this.app.ui.selectedClipId)) return this.app.setStatus('Erst einen Clip wählen');
    const v = await renameDialog('Clip wiederholen: Anzahl Kopien', this.lastRepeat, {
      maxLength: 2,
      presets: ['2', '3', '4', '7', '8', '15', '16'],
      numeric: true,
    });
    const n = Math.floor(Number(v));
    if (!v || !(n >= 1)) return;
    this.lastRepeat = String(Math.min(MAX_REPEAT, n));
    this.app.duplicateSelected(n);
  }

  private lastRepeat = '4';

  /** Auswahl des Rasterwerts unter der Taste im Lineal-Eck. */
  private gridMenu(anchor: HTMLElement): void {
    document.querySelector('.grid-menu')?.remove();
    const menu = document.createElement('div');
    menu.className = 'grid-menu';
    const cur = this.app.project.gridValue;
    for (const v of GRID_VALUES) {
      const b = document.createElement('button');
      b.className = 'hw-flat' + (v === cur ? ' on' : '') + (v.endsWith('T') ? ' trip' : '');
      b.textContent = v;
      b.onclick = () => {
        close();
        this.app.setGridValue(v);
      };
      menu.append(b);
    }
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.style.top = `${r.bottom + 2}px`;
    const close = () => {
      menu.remove();
      document.removeEventListener('pointerdown', outside, true);
    };
    const outside = (e: PointerEvent) => {
      if (!menu.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.body.append(menu);
  }

  /** Gezogene Spur und die Spuren ihrer Edit-Gruppe neu aufbauen */
  private refreshLinked(ce: ClipEdit): void {
    this.refreshTrack(ce.track);
    for (const t of new Set(ce.links.map((l) => l.track))) this.refreshTrack(t);
  }

  /** Nur eine Spur neu aufbauen (beim Ziehen von Fades und Clip-Gain). */
  private refreshTrack(t: Track): void {
    this.linkedSel = new Set(this.app.linkedClips(this.app.ui.selectedClipId).map((x) => x.clip.id));
    const lane = this.lanes.querySelector<HTMLElement>(`[data-track="${t.id}"] .lane`);
    if (!lane) return;
    this.fillLane(lane, t);
    this.updateTiles(false);
  }

  private renderClip(c: Clip, f: Fades, crossed: Set<string>): HTMLElement {
    const selected = this.app.ui.selectedClipId === c.id;
    const el = document.createElement('div');
    el.className = 'clip' + (selected ? ' selected' : this.linkedSel.has(c.id) ? ' linked' : '');
    el.dataset.clip = c.id;
    el.style.left = `${c.start * this.px}px`;
    el.style.width = `${Math.max(2, c.duration * this.px)}px`;
    const label = document.createElement('div');
    label.className = 'clip-name';
    label.textContent = c.name;
    if (c.warp) {
      // Kleines Schild wie "Elastic Audio" in Pro Tools: Clip folgt dem Tempo, Originaltempo dabei
      const tag = document.createElement('span');
      tag.className = 'clip-warp';
      tag.textContent = `W ${fmtBpm(c.warp.bpm)}`;
      tag.title = `Gewarpt: Original ${fmtBpm(c.warp.bpm)} BPM, ${c.warp.mode === 'beats' ? 'BEATS' : 'TONES'}`;
      label.prepend(tag);
    }
    const wave = document.createElement('div');
    wave.className = 'wave';
    el.append(label, wave);
    if (f.fadeIn > 0 || f.fadeOut > 0) el.append(fadeOverlay(f, c.duration));
    const db = clipGainDb(c);
    if (selected || db !== 0) {
      // Clip-Gain wie der kleine Fader unten links im Clip in Pro Tools: hoch/runter ziehen
      const gain = document.createElement('div');
      gain.className = 'clip-gain' + (db !== 0 ? ' on' : '');
      gain.dataset.clip = c.id;
      gain.textContent = fmtDb(db);
      gain.title = 'Clip-Gain: ziehen ändert, doppelt tippen setzt auf 0 dB';
      // Nicht unter dem Crossfade-Kästchen verstecken
      if (crossed.has(`${c.id}:in`)) gain.style.left = `calc(${(f.fadeIn / c.duration) * 100}% + 3px)`;
      el.append(gain);
    }
    if (selected) {
      // Fade-Griffe oben in den Ecken; Antippen wechselt die Kurve
      for (const side of ['in', 'out'] as const) {
        // Liegt auf dieser Seite ein Crossfade, hat sein Kästchen die Griffe
        if (crossed.has(`${c.id}:${side}`)) continue;
        const h = document.createElement('div');
        h.className = `fade-h ${side}`;
        h.dataset.clip = c.id;
        h.dataset.side = side;
        const len = side === 'in' ? f.fadeIn : f.fadeOut;
        h.style[side === 'in' ? 'left' : 'right'] = `${(len / c.duration) * 100}%`;
        if (len > 0) h.dataset.shape = FADE_LABELS[side === 'in' ? f.inShape : f.outShape];
        h.title = side === 'in' ? 'Fade-In: ziehen, antippen wechselt die Kurve' : 'Fade-Out: ziehen, antippen wechselt die Kurve';
        el.append(h);
      }
    }
    return el;
  }

  private renderXfade(a: Clip, b: Clip, fa: Fades, fb: Fades, len: number): HTMLElement {
    const el = document.createElement('div');
    el.className = 'xfade';
    el.dataset.a = a.id;
    el.dataset.b = b.id;
    el.dataset.from = String(b.start);
    el.dataset.len = String(len);
    el.style.left = `${b.start * this.px}px`;
    el.style.width = `${len * this.px}px`;
    el.title = 'Crossfade: antippen wechselt die Kurve';
    const svg = svgEl('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none' });
    const pts = (fn: (x: number) => number) => {
      const out: string[] = [];
      for (let i = 0; i <= 24; i++) out.push(`${(i / 24) * 100},${100 - fn(i / 24) * 100}`);
      return out.join(' ');
    };
    // Ausblendung des früheren Clips und Einblendung des späteren über die Überlappung
    const off = b.start - a.start;
    svg.append(
      svgEl('polyline', { points: pts((x) => fadeGainAt(fa, a.duration, off + x * len)), class: 'xf-out' }),
      svgEl('polyline', { points: pts((x) => fadeGainAt(fb, b.duration, x * len)), class: 'xf-in' }),
    );
    // Griffe an beiden Enden: nach außen ziehen verlängert den Crossfade, nach innen kürzt ihn
    for (const edge of ['l', 'r'] as const) {
      const h = document.createElement('div');
      h.className = `xf-h ${edge}`;
      h.dataset.edge = edge;
      el.append(h);
    }
    el.append(svg);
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
    const viewW = Math.max(1, this.scroller.clientWidth - headerW());
    const sl = this.scroller.scrollLeft;
    const keepFrom = sl - viewW * 2;
    const keepTo = sl + viewW * 3;
    const drawFrom = sl - viewW * 0.5;
    const drawTo = sl + viewW * 1.5;
    const clipH = this.trackH - 18;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const byId = this.clipsById();
    const used = new Set<string>();
    this.lanes.querySelectorAll<HTMLElement>('.clip, .tclip').forEach((el) => {
      const c = byId.get(el.dataset.clip!);
      const wave = el.querySelector<HTMLElement>('.wave');
      const buf = c && this.app.engine.buffers.get(c.bufferId);
      // MIDI-Clips zeigen ihre Noten, nicht die gerechnete Wellenform
      if (!c || !wave || (!buf && !c.midi)) return;
      // Take-Spuren sind niedriger als die Spur
      const h = el.dataset.h ? Number(el.dataset.h) : clipH;
      const left = c.start * this.px;
      const w = Math.max(1, Math.round(c.duration * this.px));
      // Mit Clip-id: Duplikate teilen sich sonst Kachel-Canvases, die nur in einem Clip hängen können
      const base = `${c.id}|${c.bufferId}|${c.offset.toFixed(4)}|${c.duration.toFixed(4)}|${w}|${h}|${clipGainDb(c)}|${c.midi ? notesSig(c.midi.notes) + this.app.project.bpm : ''}|`;
      const tiles = Math.ceil(w / TILE);
      const present = new Map<number, HTMLElement>();
      for (const cv of wave.querySelectorAll<HTMLElement>('[data-tile]')) present.set(Number(cv.dataset.tile), cv);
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
          cv = c.midi ? this.drawNoteTile(c, i * TILE, tw, w, h, dpr) : this.drawTile(c, buf!, i * TILE, tw, w, h, dpr);
          cv.dataset.tile = String(i);
          // Prozentangaben, damit die Kacheln beim Pinch-Zoom mit dem Clip mitskalieren
          cv.style.left = `${((i * TILE) / w) * 100}%`;
          cv.style.width = `${(tw / w) * 100}%`;
          this.tileCache.set(key, cv);
          this.freezeTile(key, cv as HTMLCanvasElement);
        }
        used.add(key);
        wave.append(cv);
      }
    });
    if (full) for (const k of [...this.tileCache.keys()]) if (!used.has(k)) this.tileCache.delete(k);
  }

  /**
   * Gezeichnete Kachel gegen ein Bild tauschen. Jede Canvas ist im Browser eine eigene Ebene, die bei
   * jedem Bild (Playhead, Meter, Zähler) neu übergeben wird: mit 12 Spuren rund ein Drittel der
   * Bildzeit beim Abspielen. Ein <img> wird dagegen einmal gerastert und bleibt liegen.
   */
  private freezeTile(key: string, cv: HTMLCanvasElement): void {
    if (typeof cv.toBlob !== 'function') return;
    cv.toBlob((blob) => {
      if (!blob || this.tileCache.get(key) !== cv) return;
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.src = url;
      img.decode().then(
        () => {
          URL.revokeObjectURL(url);
          if (this.tileCache.get(key) !== cv) return;
          img.dataset.tile = cv.dataset.tile;
          img.style.cssText = cv.style.cssText;
          img.draggable = false;
          img.alt = '';
          this.tileCache.set(key, img);
          if (cv.isConnected) cv.replaceWith(img);
        },
        () => URL.revokeObjectURL(url),
      );
    });
  }

  /** Notenvorschau eines MIDI-Clips (Tonhöhenbereich der Noten füllt die Höhe) */
  private drawNoteTile(c: Clip, x0: number, tw: number, w: number, h: number, dpr: number): HTMLCanvasElement {
    const cv = document.createElement('canvas');
    const W = Math.max(1, Math.round(tw * dpr));
    const H = Math.max(1, Math.round(h * dpr));
    cv.width = W;
    cv.height = H;
    const g = cv.getContext('2d')!;
    const notes = c.midi!.notes;
    if (!notes.length) return cv;
    let lo = 127, hi = 0;
    for (const n of notes) {
      lo = Math.min(lo, n.p);
      hi = Math.max(hi, n.p);
    }
    // Mindestens eine Oktave Bereich, damit einzelne Noten nicht die ganze Höhe einnehmen
    const span = Math.max(12, hi - lo + 1);
    const top = (lo + hi) / 2 + span / 2;
    const rowH = (H - 4 * dpr) / span;
    const bpm = this.app.project.bpm;
    const pps = (w * dpr) / c.duration;
    g.fillStyle = INK.wave;
    for (const n of notes) {
      if (n.m) continue;
      const x = (ticksToSec(n.t, bpm) - c.offset) * pps - x0 * dpr;
      const nw = Math.max(dpr, ticksToSec(n.d, bpm) * pps - dpr);
      if (x > W || x + nw < 0) continue;
      const y = 2 * dpr + (top - 0.5 - n.p) * rowH;
      g.fillRect(x, y, nw, Math.max(dpr * 1.5, rowH - dpr));
    }
    return cv;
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
    // Clip-Gain skaliert die Wellenform mit; was über Vollaussteuerung ginge, wird rot
    const k = dbToGain(clipGainDb(c));
    for (let x = 0; x < W; x++) {
      const lo = cols[x * 2] * k, hi = cols[x * 2 + 1] * k;
      const over = hi > 1 || lo < -1;
      const l = Math.max(-1, lo), u = Math.min(1, hi);
      g.fillStyle = over ? INK.waveOver : INK.wave;
      g.fillRect(x, mid - u * mid, 1, Math.max(1, (u - l) * mid));
    }
    return cv;
  }

  /** Punkt, der gerade gezogen wird (hervorgehoben, mit Wert) */
  private autoActive: { trackId: string; index: number } | null = null;

  /** Zeichnet die sichtbaren Automationslinien (Canvas folgt dem Scrollen). */
  drawAutomation(): void {
    const w = this.scroller.clientWidth - headerW();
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
    const w = this.scroller.clientWidth - headerW();
    if (w <= 0) return;
    const cv = this.ruler;
    cv.style.width = `${w}px`;
    cv.style.height = `${RULER_H}px`;
    cv.width = w * dpr;
    cv.height = RULER_H * dpr;
    cv.style.left = `${this.scroller.scrollLeft + headerW()}px`;
    const g = cv.getContext('2d')!;
    g.scale(dpr, dpr);
    const sl = this.scroller.scrollLeft;
    const X = (t: number) => t * this.px - sl;

    // --- Marker-Lineal: Abschnitte als farbige Balken, Marker als gelbe Fähnchen ---
    const mg = g.createLinearGradient(0, 0, 0, MARK_H);
    mg.addColorStop(0, INK.markerTop);
    mg.addColorStop(1, INK.markerBottom);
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
    g.fillStyle = INK.rulerLine;
    g.fillRect(0, MARK_H - 1, w, 1);

    // --- Takt-Lineal ---
    const top = MARK_H;
    const h = RULER_H - MARK_H;
    g.fillStyle = INK.rulerBg;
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
        g.fillStyle = INK.rulerText;
        g.fillRect(Math.round(x), top + 7, 1, h - 7);
        g.fillText(String(b + 1), x + 3, top + 8);
      }
      if (beat * this.px > 10) {
        g.fillStyle = INK.rulerTick;
        for (let k = 1; k < project.beatsPerBar; k++) g.fillRect(Math.round(x + k * beat * this.px), RULER_H - 6, 1, 6);
      }
    }
    if (this.app.ui.grid) {
      // Rasterteilung als kurze Striche unten im Lineal
      g.fillStyle = INK.rulerSub;
      for (const l of gridLines(sl / this.px, (sl + w) / this.px, this.app.gridSpec, this.px)) {
        if (l.level === 2) g.fillRect(Math.round(X(l.time)), RULER_H - 3, 1, 3);
      }
    }
    g.fillStyle = INK.rulerLine;
    g.fillRect(0, RULER_H - 1, w, 1);
    this.drawGrid();
  }

  /**
   * Rasterlinien über den Spuren ("Grid Lines"). Im Grid-Modus jede Rasterlinie, Taktstriche am
   * kräftigsten, Zählzeiten mittel, Unterteilungen zart; im Slip-Modus nur die Taktstriche.
   * Die Linien liegen über den Clips, damit man kurze Clips genau an einer Linie ausrichten kann.
   */
  private drawGrid(): void {
    const cv = this.gridCanvas;
    const sc = this.scroller;
    const w = sc.clientWidth - headerW();
    // Unterkante der letzten Spur (darunter liegen „+ Neue Spur“ und „n ausgeblendet“)
    const tracksBottom = RULER_H + this.tracksH;
    const top = sc.scrollTop + RULER_H;
    const h = Math.min(sc.clientHeight - RULER_H, tracksBottom - top);
    if (w <= 0 || h <= 0) {
      cv.style.display = 'none';
      return;
    }
    cv.style.display = 'block';
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    if (cv.width !== W) cv.width = W;
    if (cv.height !== H) cv.height = H;
    cv.style.width = `${w}px`;
    cv.style.height = `${h}px`;
    cv.style.left = `${sc.scrollLeft + headerW()}px`;
    cv.style.top = `${top}px`;
    const g = cv.getContext('2d')!;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, W, H);
    const sl = sc.scrollLeft;
    const grid = this.app.ui.grid;
    const lines: GridLine[] = gridLines(sl / this.px, (sl + w) / this.px, this.app.gridSpec, this.px, grid ? 6 : 24);
    const style = grid ? GRID_STYLE : SLIP_STYLE;
    for (const l of lines) {
      const s = style[l.level];
      if (!s) continue;
      g.fillStyle = s;
      g.fillRect(Math.round((l.time * this.px - sl) * dpr), 0, Math.max(1, Math.round(dpr * (l.level === 0 ? 1 : 0.75))), H);
    }
    if (this.snapLine !== null) {
      // Ziel beim Einrasten: kräftige Linie mit Position, wie die Vorschau beim Ziehen in Pro Tools
      const x = Math.round((this.snapLine * this.px - sl) * dpr);
      g.fillStyle = '#ff9d00';
      g.fillRect(x - Math.round(dpr), 0, Math.round(2 * dpr), H);
      const p = this.app.project;
      const label = formatBBT(this.snapLine, p.bpm, p.beatsPerBar);
      g.font = `bold ${10 * dpr}px Tahoma, Verdana, sans-serif`;
      g.textBaseline = 'top';
      const tw = g.measureText(label).width + 6 * dpr;
      const lx = Math.min(x + 3 * dpr, W - tw);
      g.fillStyle = 'rgba(20,22,26,0.85)';
      g.fillRect(lx, 2 * dpr, tw, 14 * dpr);
      g.fillStyle = '#ffcf7a';
      g.fillText(label, lx + 3 * dpr, 4 * dpr);
    }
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
      this.loopShade.style.left = `${headerW() + loop.start * this.px}px`;
      this.loopShade.style.width = `${(loop.end - loop.start) * this.px}px`;
      this.loopShade.style.setProperty('--lc', this.loopColor());
    }
    this.corner.querySelector('.rc-loop')!.classList.toggle('on', p.loopOn);
    this.corner.querySelector('.rc-punch')!.classList.toggle('on', p.punch);
    const gb = this.corner.querySelector<HTMLElement>('.rc-grid')!;
    gb.textContent = p.gridValue;
    gb.classList.toggle('on', this.app.ui.grid);
    this.drawRuler();
    this.drawAutomation();
  }

  updateCursor(): void {
    this.cursorLine.style.left = `${headerW() + this.app.ui.cursor * this.px}px`;
    this.updateTimeline();
  }

  /** Wird pro Animationsframe aufgerufen: Playhead, Auto-Scroll, Meter. */
  tick(dt: number): void {
    const e = this.app.engine;
    const playing = e.playing;
    this.playhead.style.display = playing ? 'block' : 'none';
    // Nur zwischengespeicherte Größen und Scrollwerte lesen: Der Zähler oben wurde in diesem Bild
    // schon geschrieben, jede Abfrage von clientWidth/scrollLeft erzwänge sonst ein Layout pro Bild
    const { w: scW, h: scH } = this.scSize;
    if (playing) {
      const x = Math.max(0, e.position()) * this.px;
      this.playhead.style.transform = `translateX(${headerW() + x}px)`;
      // Seitenweises Mitscrollen ("Page Scroll") wie in klassischen DAWs
      const viewW = scW - headerW();
      if (!this.gestureActive && (x > this.scrollL + viewW - 20 || x < this.scrollL)) {
        this.scroller.scrollLeft = this.scrollL = Math.max(0, x - 20);
      }
      if (x + 200 > this.contentSize.w - headerW()) this.content.style.width = `${headerW() + x + viewW}px`;
    }
    if (this.app.automationWriting) this.drawAutomation();
    // Nur die Meter der sichtbaren Spuren zeichnen (bei vielen Spuren liegt der Rest außerhalb)
    const top = this.scrollT - this.trackH;
    const bottom = this.scrollT + scH + this.trackH;
    for (const row of this.rows) {
      if (row.takes || row.top + row.h < top || row.top > bottom) continue;
      const t = row.track;
      const m = this.meters.get(t.id);
      const a = t.armed && e.micOpen ? e.inputMeters() : e.metersFor(t.id) ?? null;
      m?.update(a, dt);
      // M-Taste folgt der Mute-Automation
      if (playing && t.auto.mute.length) {
        const btn = row.el.querySelector('.mini.mute');
        btn?.classList.toggle('on', this.app.liveValue(t, 'mute') >= 0.5);
      }
    }
  }

  // ---------- Gesten ----------

  private gestureActive = false;
  /** Größen und Scrollstand, ohne Layout abzufragen (für tick) */
  private scSize: ElementSize;
  private contentSize: ElementSize;
  private scrollL = 0;
  private scrollT = 0;

  private installGestures(): void {
    const pointers = new Map<number, { x: number; y: number }>();
    let mode: 'none' | 'pan' | 'clip' | 'pinch' | 'tap' | 'select' | 'ruler' | 'auto' | 'clipEdit' | 'take' = 'none';
    /** Finger in einer Take-Spur: Antippen tauscht den Comp-Abschnitt, Wischen legt den Bereich in den Comp */
    let tk: { trackId: string; takeId: string; lane: HTMLElement; swipe: boolean; preview: HTMLElement | null; range: { start: number; end: number } | null } | null = null;
    const dropTake = () => {
      tk?.preview?.remove();
      tk = null;
    };
    /** Breakpoint, der gezogen wird (bzw. Linie, auf der ein neuer entsteht) */
    let ad: (AutoHit & { moved: boolean }) | null = null;
    /** Antippen in einer Automationsspur abseits der Linie: neuer Punkt beim Loslassen */
    let autoTap: AutoHit | null = null;
    /** Fade-, Crossfade- oder Clip-Gain-Griff, der gerade gezogen wird */
    let ce: ClipEdit | null = null;
    let start = { x: 0, y: 0, sl: 0, st: 0 };
    let drag: {
      clip: Clip;
      el: HTMLElement;
      startTime: number;
      grabTime: number;
      /** Spur und Listenplatz beim Anfassen, für den Abbruch */
      origin: { trackId: string; index: number; start: number };
      link?: ClipLink;
      els: Map<string, HTMLElement>;
    } | null = null;
    let pinch = { dist: 0, px: 0, time: 0, midX: 0, midY: 0, st: 0 };
    /** Was im Lineal angefasst wurde */
    let rul: RulerGrab | null = null;
    let rulMoved = false;
    let longPress: number | null = null;
    /** Langes Drücken im Lineal erkannt, Aktion folgt beim Loslassen */
    let held = false;
    /**
     * Element unter dem Finger beim Aufsetzen. Wegen setPointerCapture ist das Ziel von
     * pointerup immer der Scroller, ein angetippter Clip ließe sich daran nicht mehr erkennen.
     */
    let downTarget: HTMLElement | null = null;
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
      if ((e.target as HTMLElement).closest('.track-head, .take-head, .add-track, .ruler-corner')) return;
      sc.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.gestureActive = true;
      if (pointers.size === 2) {
        // Zweiter Finger: laufenden Drag abbrechen und in den Pinch-Zoom wechseln. Der Clip geht
        // dorthin zurück, wo er angefasst wurde (sonst bliebe er halb verschoben über anderen Clips liegen)
        cancelLongPress();
        if (drag) this.app.cancelMove(drag.clip.id, drag.origin, drag.link);
        drag = null;
        this.snapLine = null;
        ad = null;
        autoTap = null;
        this.autoActive = null;
        if (ce?.moved) this.app.changed(true);
        ce = null;
        if (mode === 'select') this.app.setLoop(this.app.project.loop, true);
        commitRuler();
        dropTake();
        mode = 'pinch';
        const m = mid();
        pinch = { dist: dist(), px: this.px, time: this.timeAt(m.x), midX: m.x, midY: m.y, st: sc.scrollTop };
        return;
      }
      if (pointers.size > 2) return;
      start = { x: e.clientX, y: e.clientY, sl: sc.scrollLeft, st: sc.scrollTop };
      downTarget = e.target as HTMLElement;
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
      // Take-Spur: Comping (mit jedem Werkzeug, nicht während der Aufnahme)
      const takeLane = (e.target as HTMLElement).closest<HTMLElement>('.take-lane');
      if (takeLane) {
        mode = 'take';
        tk = { trackId: takeLane.dataset.owner!, takeId: takeLane.dataset.take!, lane: takeLane, swipe: false, preview: null, range: null };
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
      const editEl = (e.target as HTMLElement).closest<HTMLElement>('.fade-h, .clip-gain, .xf-h') ?? this.handleNear(e) ?? (e.target as HTMLElement).closest<HTMLElement>('.xfade');
      if (editEl && !this.app.engine.recording) {
        ce = this.clipEditStart(editEl, e.clientX);
        if (ce) {
          mode = 'clipEdit';
          return;
        }
      }
      mode = 'tap';
      const clipEl = (e.target as HTMLElement).closest<HTMLElement>('.clip');
      if (clipEl && this.app.ui.tool === 'grab' && !this.app.engine.recording) {
        const found = this.app.findClip(clipEl.dataset.clip!);
        if (found) {
          // Edit-Gruppe: die Clips im selben Bereich auf den anderen Spuren gehen mit
          const link = this.app.clipLink(found.clip.id);
          const els = new Map<string, HTMLElement>();
          for (const l of link?.clips ?? []) {
            const x = this.lanes.querySelector<HTMLElement>(`.clip[data-clip="${l.clip.id}"]`);
            if (x) els.set(l.clip.id, x);
          }
          const origin = { trackId: found.track.id, index: found.track.clips.indexOf(found.clip), start: found.clip.start };
          drag = { clip: found.clip, el: clipEl, startTime: found.clip.start, grabTime: this.timeAt(e.clientX), origin, link, els };
          this.app.ui.selectedClipId = found.clip.id;
          this.app.ui.selectedTrackId = found.track.id;
          this.lanes.querySelectorAll('.clip.selected, .clip.linked').forEach((x) => x.classList.remove('selected', 'linked'));
          clipEl.classList.add('selected');
          for (const x of els.values()) x.classList.add('linked');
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
        sc.scrollLeft = pinch.time * px - (m.x - r.left - headerW());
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
      if (mode === 'clipEdit' && ce) {
        if (!ce.moved && Math.hypot(dx, dy) < 6) return;
        ce.moved = true;
        this.clipEditMove(ce, e.clientX, dy);
        return;
      }
      if (mode === 'ruler' && rul) {
        if (!rulMoved && Math.abs(dx) < 8) return;
        rulMoved = true;
        cancelLongPress();
        this.dragRuler(rul, this.timeAt(e.clientX), start.sl - dx);
        return;
      }
      if (mode === 'take' && tk) {
        if (!tk.swipe) {
          if (Math.hypot(dx, dy) < 8) return;
          // Senkrecht: einfach scrollen. Waagerecht: Bereich für den Comp überstreichen
          if (Math.abs(dy) > Math.abs(dx) || this.app.engine.recording) {
            dropTake();
            mode = 'pan';
          } else {
            tk.swipe = true;
            tk.preview = document.createElement('div');
            tk.preview.className = 'comp-swipe';
            tk.lane.append(tk.preview);
          }
        }
        if (tk?.swipe) {
          this.takeSwipe(tk, this.app.snap(this.timeAt(start.x)), this.app.snap(this.timeAt(e.clientX)));
          return;
        }
      }
      if (mode === 'tap' && Math.hypot(dx, dy) > 8) {
        // Selector: Ziehen wählt einen Zeitbereich (wird zum Loop-Bereich), Grabber: Clip/Scrollen
        mode = drag ? 'clip' : this.app.ui.tool === 'select' ? 'select' : 'pan';
        if (mode === 'clip') this.lanes.querySelectorAll('.clip-tools').forEach((x) => x.remove());
      }
      if (mode === 'pan') {
        sc.scrollLeft = start.sl - dx;
        sc.scrollTop = start.st - dy;
      } else if (mode === 'select') {
        const a = this.app.snap(this.timeAt(start.x));
        this.app.setLoop(normalizeRange(a, this.app.snap(this.timeAt(e.clientX))), false);
      } else if (mode === 'clip' && drag) {
        const t = this.app.snap(drag.startTime + this.timeAt(e.clientX) - drag.grabTime);
        // Gruppen-Clips bleiben auf ihren Spuren; auf einen Ordner lässt sich nichts legen
        const over = drag.link ? undefined : this.trackAt(e.clientY);
        const target = over && over.kind !== 'folder' ? over : undefined;
        const before = this.app.findClip(drag.clip.id)?.track;
        this.app.moveClip(drag.clip.id, t, target?.id ?? before!.id, drag.link);
        drag.el.style.left = `${drag.clip.start * this.px}px`;
        for (const l of drag.link?.clips ?? []) {
          const x = drag.els.get(l.clip.id);
          if (x) x.style.left = `${l.clip.start * this.px}px`;
        }
        if (this.app.ui.grid) {
          this.snapLine = drag.clip.start;
          this.drawGrid();
        }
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
      if (mode === 'take' && tk) {
        const g = tk;
        dropTake();
        if (g.swipe && g.range) this.app.compRange(g.trackId, g.takeId, g.range.start, g.range.end);
        else if (!g.swipe && e.type === 'pointerup' && !this.app.engine.recording) this.app.compSegmentAt(g.trackId, g.takeId, this.timeAt(e.clientX));
      }
      if (mode === 'clipEdit' && ce) {
        if (ce.moved) this.app.changed(true);
        else if (e.type === 'pointerup') this.clipEditTap(ce);
        ce = null;
      }
      if (mode === 'tap' && e.type === 'pointerup' && autoTap) {
        // Wie der Grabber in Pro Tools: Tippen in die Automationsspur setzt dort einen Punkt
        const h = autoTap;
        insertPoint(h.track.auto[h.param], { t: this.app.snap(h.time), v: laneValue(h.param, h.y, h.h) });
        this.app.ui.selectedTrackId = h.track.id;
        this.app.changed();
      } else if (mode === 'tap' && e.type === 'pointerup') this.tap(e, downTarget);
      autoTap = null;
      this.snapLine = null;
      if (mode === 'clip' && drag) this.app.commitMove(drag.clip.id, drag.link);
      else this.drawGrid();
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
        sc.scrollLeft = t * px - (e.clientX - r.left - headerW());
      },
      { passive: false },
    );
  }

  /** Vorschau beim Wischen über eine Take-Spur: der Bereich, der in den Comp kommt */
  private takeSwipe(g: { trackId: string; takeId: string; preview: HTMLElement | null; range: { start: number; end: number } | null }, a: number, b: number): void {
    const take = this.app.track(g.trackId)?.takes.find((x) => x.id === g.takeId);
    if (!take || !g.preview) return;
    const from = Math.max(take.start, Math.min(a, b));
    const to = Math.min(take.start + take.duration, Math.max(a, b));
    g.range = to > from ? { start: from, end: to } : null;
    g.preview.style.display = g.range ? 'block' : 'none';
    if (!g.range) return;
    g.preview.style.left = `${from * this.px}px`;
    g.preview.style.width = `${(to - from) * this.px}px`;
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

  // ---------- Fades, Crossfades, Clip-Gain ----------

  private lastGainTap = 0;

  /**
   * Fade- oder Crossfade-Griff in Fingernähe. Die Griffe sind klein und ihr Fangbereich endet am
   * Clip-Rand (overflow: hidden), am Fade-Out also gerade da, wo der Daumen meist landet. Darum
   * zählt hier der Abstand zur Griffmitte, auch knapp außerhalb des Clips.
   */
  private handleNear(e: PointerEvent): HTMLElement | null {
    const reach = e.pointerType === 'touch' ? FADE_REACH_TOUCH : FADE_REACH_MOUSE;
    let best: HTMLElement | null = null;
    let bestD = reach;
    for (const h of this.lanes.querySelectorAll<HTMLElement>('.fade-h, .xf-h')) {
      const r = h.getBoundingClientRect();
      const d = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
      if (d < bestD) {
        best = h;
        bestD = d;
      }
    }
    return best;
  }

  /** Griff angefasst: Ausgangszustand merken, damit jede Bewegung vom Anfang aus rechnet. */
  private clipEditStart(el: HTMLElement, x0: number): ClipEdit | null {
    const ce = this.clipEditGrab(el, x0);
    return ce && this.withLinks(ce);
  }

  private clipEditGrab(el: HTMLElement, x0: number): ClipEdit | null {
    const links: ClipEditLink[] = [];
    const box = el.closest<HTMLElement>('.xfade');
    if (box) {
      const a = this.app.findClip(box.dataset.a!), b = this.app.findClip(box.dataset.b!);
      if (!a || !b) return null;
      const edge = el.dataset.edge;
      if (!edge) return { kind: 'xfade', track: a.track, clip: a.clip, other: b.clip, moved: false, x0, init: 0, snap: [], links };
      // Linke Kante verhält sich wie der Fade-Out-Griff des früheren Clips, rechte wie der Fade-In-Griff des späteren
      return { kind: 'cross', side: edge === 'l' ? 'out' : 'in', track: a.track, clip: a.clip, other: b.clip, moved: false, x0, init: overlap(a.clip, b.clip), snap: [{ ...a.clip }, { ...b.clip }], links };
    }
    const found = this.app.findClip(el.dataset.clip!);
    if (!found) return null;
    const { track, clip } = found;
    if (el.classList.contains('clip-gain')) {
      return { kind: 'gain', track, clip, moved: false, x0, init: clipGainDb(clip), snap: [], links };
    }
    const side = el.dataset.side as 'in' | 'out';
    // Stößt auf dieser Seite ein anderer Clip an (oder überlappt), wird aus dem Fade ein Crossfade
    const other = neighbor(track.clips, clip, side);
    const f = trackFades(track.clips).get(clip.id)!;
    if (other) {
      const [a, b] = side === 'out' ? [clip, other] : [other, clip];
      const buf = this.app.engine.buffers.get(a.bufferId);
      // Ohne Material für einen Crossfade (Loops Stoß an Stoß) wird ein normaler Fade daraus,
      // statt dass der Griff gar nichts tut
      if (overlap(a, b) > 0 || crossfadeRoom(a, b, buf ? buf.duration : a.offset + a.duration) >= MIN_FADE) {
        return { kind: 'cross', side, track, clip: a, other: b, moved: false, x0, init: overlap(a, b), snap: [{ ...a }, { ...b }], links };
      }
    }
    return { kind: 'fade', side, track, clip, moved: false, x0, init: side === 'in' ? f.fadeIn : f.fadeOut, snap: [], links };
  }

  /**
   * Edit-Gruppe: Fades, Crossfades und Clip-Gain gehen auf den verlinkten Spuren mit. Mit geht der
   * Clip, dessen Kante an derselben Stelle liegt (edgePartner); Clip-Gain ändert sich relativ.
   */
  private withLinks(ce: ClipEdit): ClipEdit {
    const tracks = this.app.linked(ce.track, 'edit');
    if (!tracks.length) return ce;
    if (ce.kind === 'gain') {
      for (const { track, clip } of this.app.linkedClips(ce.clip.id)) ce.links.push({ track, clip, init: clipGainDb(clip), snap: [] });
      return ce;
    }
    for (const track of tracks) {
      if (ce.kind === 'fade') {
        const side = ce.side!;
        const edge = side === 'in' ? ce.clip.start : ce.clip.start + ce.clip.duration;
        const c = edgePartner(track.clips, edge, side);
        // Stößt dort ein Clip an, wäre es ein Crossfade: dann nicht mitnehmen
        if (!c || neighbor(track.clips, c, side)) continue;
        const f = trackFades(track.clips).get(c.id)!;
        ce.links.push({ track, clip: c, init: side === 'in' ? f.fadeIn : f.fadeOut, snap: [] });
      } else {
        // Crossfade: das Clip-Paar mit der Stoßkante an derselben Stelle
        const a = edgePartner(track.clips, ce.clip.start + ce.clip.duration, 'out');
        const b = a && neighbor(track.clips, a, 'out');
        if (a && b) ce.links.push({ track, clip: a, other: b, init: overlap(a, b), snap: [{ ...a }, { ...b }] });
      }
    }
    return ce;
  }

  private clipEditMove(ce: ClipEdit, clientX: number, dy: number): void {
    const { clip } = ce;
    if (ce.kind === 'xfade') return;
    const setGain = (c: Clip, db: number) => {
      if (db === 0) delete c.gainDb;
      else c.gainDb = db;
    };
    if (ce.kind === 'gain') {
      // Nach oben ziehen = lauter, 0,2 dB pro Pixel; verlinkte Clips um denselben Betrag
      const db = clampGainDb(ce.init - dy * 0.2);
      setGain(clip, db);
      for (const l of ce.links) setGain(l.clip, clampGainDb(l.init + db - ce.init));
      this.app.changed(false);
      this.refreshLinked(ce);
      return;
    }
    const dt = (clientX - ce.x0) / this.px;
    if (ce.kind === 'fade') {
      const f = trackFades(ce.track.clips).get(clip.id)!;
      let len: number;
      if (ce.side === 'in') len = this.app.snap(clip.start + ce.init + dt) - clip.start;
      else len = clip.start + clip.duration - this.app.snap(clip.start + clip.duration - ce.init + dt);
      const room = clip.duration - (ce.side === 'in' ? f.fadeOut : f.fadeIn);
      len = Math.max(0, Math.min(room, len));
      const key = ce.side === 'in' ? 'fadeIn' : 'fadeOut';
      const setFade = (c: Clip, v: number) => {
        if (v < MIN_FADE) delete c[key];
        else c[key] = v;
      };
      setFade(clip, len);
      // Verlinkte Clips: dieselbe Länge, soweit der Clip lang genug ist
      for (const l of ce.links) {
        const lf = trackFades(l.track.clips).get(l.clip.id);
        if (lf) setFade(l.clip, Math.min(l.clip.duration - (ce.side === 'in' ? lf.fadeOut : lf.fadeIn), len));
      }
    } else if (ce.kind === 'cross' && ce.other) {
      // Crossfade wächst zu beiden Seiten der Schnittstelle, darum doppelte Fingerstrecke
      const len = Math.max(0, ce.init + (ce.side === 'out' ? -dt : dt) * 2);
      const cross = (a: Clip, b: Clip, snap: Clip[]) => {
        Object.assign(a, snap[0]);
        Object.assign(b, snap[1]);
        const buf = this.app.engine.buffers.get(a.bufferId);
        setCrossfade(a, b, len, buf ? buf.duration : a.offset + a.duration);
      };
      cross(clip, ce.other, ce.snap);
      for (const l of ce.links) if (l.other) cross(l.clip, l.other, l.snap);
    }
    this.refreshLinked(ce);
  }

  /** Antippen: Fade-Kurve wechseln (beim Crossfade beide Seiten), doppelt auf Gain = 0 dB. */
  private clipEditTap(ce: ClipEdit): void {
    if (ce.kind === 'gain') {
      const now = performance.now();
      if (now - this.lastGainTap < 350) {
        delete ce.clip.gainDb;
        for (const l of ce.links) delete l.clip.gainDb;
        this.app.changed(true);
      } else if (this.app.ui.selectedClipId !== ce.clip.id) {
        this.app.ui.selectedClipId = ce.clip.id;
        this.app.ui.selectedTrackId = ce.track.id;
        this.app.emit(true);
      }
      this.lastGainTap = now;
      return;
    }
    const f = trackFades(ce.track.clips);
    if (ce.kind === 'fade') {
      const cur = ce.side === 'in' ? f.get(ce.clip.id)!.inShape : f.get(ce.clip.id)!.outShape;
      for (const c of [ce.clip, ...ce.links.map((l) => l.clip)]) {
        if (ce.side === 'in') c.fadeInShape = nextShape(cur);
        else c.fadeOutShape = nextShape(cur);
      }
      this.app.setStatus(`${ce.side === 'in' ? 'Fade-In' : 'Fade-Out'}: ${FADE_LABELS[nextShape(cur)]}`);
    } else if (ce.other) {
      // Crossfade (Kästchen oder Griff an der Stoßkante): beide Kurven gemeinsam
      const s = nextShape(f.get(ce.other.id)!.inShape);
      ce.clip.fadeOutShape = s;
      ce.other.fadeInShape = s;
      for (const l of ce.links) {
        l.clip.fadeOutShape = s;
        if (l.other) l.other.fadeInShape = s;
      }
      this.app.setStatus(`Crossfade: ${FADE_LABELS[s]}`);
    }
    this.app.changed(true);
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

  private tap(e: PointerEvent, downTarget: HTMLElement | null): void {
    const target = downTarget ?? (e.target as HTMLElement);
    const t = this.app.snap(this.timeAt(e.clientX));
    const track = this.trackAt(e.clientY);
    const clipEl = target.closest<HTMLElement>('.clip');
    const id = clipEl?.dataset.clip ?? null;
    // MIDI-Clip, der schon gewählt ist, noch einmal antippen: Piano Roll
    if (id && id === this.app.ui.selectedClipId && this.app.findClip(id)?.clip.midi) {
      this.onPianoRoll(id);
      return;
    }
    // Doppeltipp auf eine leere Stelle einer Instrument-Spur: neuer MIDI-Clip (ein Takt)
    if (!id && track?.instrument && !this.app.engine.recording && !this.app.ui.autoView[track.id]) {
      const now = performance.now();
      if (this.lastLaneTap.trackId === track.id && now - this.lastLaneTap.time < 400) {
        this.lastLaneTap = { time: 0, trackId: '' };
        const c = this.app.createMidiClip(track.id, this.timeAt(e.clientX));
        if (c) this.onPianoRoll(c.id);
        return;
      }
      this.lastLaneTap = { time: now, trackId: track.id };
    }
    this.app.ui.selectedClipId = id;
    if (track) this.app.ui.selectedTrackId = track.id;
    this.app.locate(t);
    this.app.emit(true);
  }

  zoom(factor: number): void {
    const sc = this.scroller;
    const centerT = (sc.scrollLeft + (sc.clientWidth - headerW()) / 2) / this.px;
    this.app.ui.pxPerSec = Math.min(MAX_PX, Math.max(MIN_PX, this.px * factor));
    this.render();
    sc.scrollLeft = centerT * this.px - (sc.clientWidth - headerW()) / 2;
  }
}

/** Farben der Rasterlinien je Ebene (Taktstrich, Zählzeit, Unterteilung) */
const GRID_STYLE = GRID_INK;
const SLIP_STYLE = SLIP_INK;

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/** Fade-Kurven als Schatten über dem Clip; skaliert per Prozent mit dem Zoom mit. */
function fadeOverlay(f: Fades, duration: number): SVGElement {
  const svg = svgEl('svg', { class: 'fade-ov', viewBox: '0 0 1000 100', preserveAspectRatio: 'none' });
  const add = (from: number, to: number) => {
    const pts: string[] = [];
    const n = 32;
    for (let i = 0; i <= n; i++) {
      const t = from + ((to - from) * i) / n;
      pts.push(`${(t / duration) * 1000},${100 - fadeGainAt(f, duration, t) * 100}`);
    }
    const x0 = (from / duration) * 1000, x1 = (to / duration) * 1000;
    svg.append(
      svgEl('polygon', { points: `${x0},0 ${pts.join(' ')} ${x1},0`, class: 'fo-shade' }),
      svgEl('polyline', { points: pts.join(' '), class: 'fo-line' }),
    );
  };
  if (f.fadeIn > 0) add(0, f.fadeIn);
  if (f.fadeOut > 0) add(duration - f.fadeOut, duration);
  return svg;
}

function fmtDb(db: number): string {
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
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

interface ClipEdit {
  kind: 'fade' | 'cross' | 'xfade' | 'gain';
  side?: 'in' | 'out';
  track: Track;
  /** Bei Crossfades der frühere Clip */
  clip: Clip;
  /** Bei Crossfades der spätere Clip */
  other?: Clip;
  moved: boolean;
  /** Fingerposition (clientX) beim ersten Ziehen */
  x0: number;
  /** Ausgangswert: Fade-/Crossfade-Länge (s) oder Clip-Gain (dB) */
  init: number;
  /** Clips vor dem Ziehen (Crossfade rechnet jedes Mal vom Ausgangszustand) */
  snap: Clip[];
  /** Edit-Gruppe: dieselbe Bearbeitung auf den verlinkten Spuren (siehe withLinks) */
  links: ClipEditLink[];
}

/** Clip (bzw. Crossfade-Paar) einer verlinkten Spur, der beim Ziehen mitgeht */
interface ClipEditLink {
  track: Track;
  clip: Clip;
  other?: Clip;
  init: number;
  snap: Clip[];
}

type RulerGrab =
  | { kind: 'marker'; marker: Marker; offset: number; time: number }
  | { kind: 'section'; section: Section; time: number }
  | { kind: 'markEmpty'; time: number }
  /** anchor = das feste Ende, das andere folgt dem Finger */
  | { kind: 'loop'; anchor: number; time: number }
  | { kind: 'loopNew'; time: number };
