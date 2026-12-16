// Dateibrowser (wie der Workspace-Browser in Pro Tools): Orte und Ordner durchblättern, Samples
// vorhören und auf eine Spur ziehen. Liegt im Edit-Fenster links (Hochformat: unten) und schiebt
// die Spuren zur Seite, statt sie zu verdecken. Die Quellen stehen in browser/sources.ts.
import './filebrowser.css';
import type { App } from '../app';
import { isInstrument } from '../model';
import { isDesktop, native } from '../audio/native/bridge';
import {
  type FileItem,
  type FolderItem,
  type Item,
  type Place,
  canLinkFolders,
  formatDuration,
  formatSize,
  libraryPlace,
  libraryWritable,
  linkFolder,
  linkedPlaces,
  loadFavorites,
  memoryPlace,
  nativePlaces,
  saveFavorites,
} from '../browser/sources';
import { type LoopInfo, SyncPreview, loopInfo, nativeOut } from '../browser/syncpreview';
import { stretchBuffer } from '../audio/stretchclient';
import { warpFactor } from '../warp';
import { popupMenu } from './menu';
import { confirmDialog } from './confirm';
import { isPortrait } from './portrait';

export interface DropTarget {
  trackId: string | null;
  start: number;
  sampler: boolean;
}

export interface FileBrowserHost {
  /** Ziel unter dem Finger (zeigt dort den Rahmen), null = nicht über den Spuren */
  dropTarget(x: number, y: number, duration: number): DropTarget | null;
  clearDrop(): void;
  /** Panel auf/zu oder Größe geändert: Edit-Fenster neu einpassen */
  layout(): void;
}

interface Meta {
  duration: number;
  channels: number;
  rate: number;
  /** min/max-Paare für die Übersicht */
  peaks: Float32Array;
}

const ICON = {
  dir: '<svg viewBox="0 0 24 24"><path d="M2 6a2 2 0 012-2h5l2 2h9a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M2 12h2l2-6 3 12 3-15 3 15 2-8 2 4h3" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  library: '<svg viewBox="0 0 24 24"><path d="M3 4h4v16H3zM9 4h4v16H9zM15 5l4-1 3 15-4 1z"/></svg>',
  linked: '<svg viewBox="0 0 24 24"><path d="M2 6a2 2 0 012-2h5l2 2h9a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2z"/><path d="M9 13h6M13 10l3 3-3 3" fill="none" stroke="#000" stroke-width="1.8"/></svg>',
  native: '<svg viewBox="0 0 24 24"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="18" cy="12" r="1.5" fill="#000"/></svg>',
  favorite: '<svg viewBox="0 0 24 24"><path d="M12 2l3 7h7l-5.5 4.5 2 7.5L12 16.5 5.5 21l2-7.5L2 9h7z"/></svg>',
  memory: '<svg viewBox="0 0 24 24"><path d="M2 6a2 2 0 012-2h5l2 2h9a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2z" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15 4l-8 8 8 8" fill="none" stroke="currentColor" stroke-width="3"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M6 4v16l14-8z"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14"/></svg>',
  grip: '<svg viewBox="0 0 24 24"><path d="M8 5h2v2H8zM14 5h2v2h-2zM8 11h2v2H8zM14 11h2v2h-2zM8 17h2v2H8zM14 17h2v2h-2z"/></svg>',
};

const PREFS_KEY = 'fastdaw.browser';
/** Wellenform/Dauer nur für Dateien bis zu dieser Größe vorab dekodieren */
const DECODE_MAX = 80e6;
const PEAK_N = 600;
/** Langes Drücken auf eine Datei hebt sie zum Ziehen auf (Finger) */
const LIFT_MS = 380;

interface Prefs {
  auto: boolean;
  /** Vorhören im Takt zum Playback, Loops im Session-Tempo */
  sync: boolean;
  volume: number;
  width: number;
  height: number;
  open: boolean;
}

function loadPrefs(): Prefs {
  const d: Prefs = { auto: true, sync: true, volume: 0.8, width: 250, height: 0.42, open: false };
  try {
    return { ...d, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') };
  } catch {
    return d;
  }
}

export class FileBrowser {
  readonly el: HTMLElement;
  private prefs = loadPrefs();
  private places: Place[] = [];
  /** Geöffnete Ordner, [] = Liste der Orte */
  private stack: FolderItem[] = [];
  private place: Place | null = null;
  private items: Item[] = [];
  private filter = '';
  private selected: FileItem | null = null;
  private meta = new Map<string, Meta>();
  private list: HTMLElement;
  private crumb: HTMLElement;
  private actions: HTMLElement;
  private search: HTMLInputElement;
  private wave: HTMLCanvasElement;
  private info: HTMLElement;
  private playBtn: HTMLButtonElement;
  private autoBtn: HTMLButtonElement;
  private syncBtn: HTMLButtonElement;
  private sync: SyncPreview;
  /** Eigener AudioContext fürs Vorhören in der Desktop-App (dort ruht der Web-Audio-Kontext) */
  /** Zuletzt dekodierte Dateien (für SYNC und schnelles erneutes Abspielen) */
  private bufs = new Map<string, AudioBuffer>();
  /** Im Session-Tempo gedehnte Loops, Schlüssel Datei@Tempo */
  private stretched = new Map<string, Promise<AudioBuffer>>();
  private vol: HTMLInputElement;
  private audio = new Audio();
  private url: string | null = null;
  private raf: number | null = null;
  private filesInput: HTMLInputElement;
  private dirInput: HTMLInputElement;
  private busy = false;
  /** Laufende Ordner-Abfrage: ältere Antworten verwerfen */
  private listGen = 0;
  private selGen = 0;

  constructor(
    private app: App,
    private host: FileBrowserHost,
  ) {
    this.el = document.createElement('aside');
    this.el.className = 'files hidden';
    this.el.innerHTML = `
      <div class="files-nav">
        <button class="files-back" aria-label="Zurück" title="Zurück">${ICON.back}</button>
        <div class="files-crumb"></div>
        <button class="files-close" aria-label="Dateibrowser schließen" title="Schließen (Alt+B)">✕</button>
      </div>
      <div class="files-tools">
        <input class="files-search" type="search" placeholder="Suchen…" aria-label="Im Ordner suchen" enterkeyhint="search">
        <div class="files-actions"></div>
      </div>
      <div class="files-list" tabindex="0" role="listbox" aria-label="Dateien"></div>
      <div class="files-preview">
        <div class="files-screen"><canvas class="files-wave"></canvas><div class="files-info"></div><div class="files-tempo" hidden></div></div>
        <div class="files-ctl">
          <button class="files-play" aria-label="Vorhören" title="Vorhören (Leertaste im Browser)">${ICON.play}</button>
          <button class="files-auto" title="Beim Antippen gleich abspielen">AUTO</button>
          <button class="files-sync" title="Im Takt zum Playback vorhören, Loops im Session-Tempo">SYNC</button>
          <input class="files-vol" type="range" min="0" max="1" step="0.01" aria-label="Lautstärke Vorhören" title="Lautstärke Vorhören">
          <button class="files-insert" title="Auf die gewählte Spur am Edit-Cursor (Doppeltipp)">+ SPUR</button>
        </div>
      </div>
      <div class="files-resize" aria-hidden="true"></div>`;
    const q = <T extends HTMLElement>(s: string) => this.el.querySelector(s) as T;
    this.list = q('.files-list');
    this.crumb = q('.files-crumb');
    this.actions = q('.files-actions');
    this.search = q('.files-search');
    this.wave = q('.files-wave');
    this.info = q('.files-info');
    this.playBtn = q('.files-play');
    this.autoBtn = q('.files-auto');
    this.syncBtn = q('.files-sync');
    const engine = app.engine;
    this.sync = new SyncPreview(
      () => engine.ctx,
      {
        get playing() {
          return engine.playing;
        },
        position: () => engine.position(),
        get bpm() {
          return app.project.bpm;
        },
      },
      // Desktop: über die native Engine (ASIO …), das WebView spielt nur aufs Windows-Standardgerät
      isDesktop() ? nativeOut(native, (e) => app.setStatus(`Vorhören: ${e.message}`)) : null,
    );
    this.sync.volume = this.prefs.volume;
    this.sync.onEnded = () => this.syncCtl();
    this.vol = q('.files-vol');
    q<HTMLButtonElement>('.files-close').onclick = () => this.close();
    q<HTMLButtonElement>('.files-back').onclick = () => this.back();
    this.search.oninput = () => {
      this.filter = this.search.value.trim().toLowerCase();
      this.renderList();
    };
    this.playBtn.onclick = () => this.togglePlay();
    this.autoBtn.onclick = () => {
      this.prefs.auto = !this.prefs.auto;
      this.savePrefs();
      this.syncCtl();
    };
    this.syncBtn.onclick = () => {
      this.prefs.sync = !this.prefs.sync;
      this.savePrefs();
      const was = this.previewing;
      this.stopPreview();
      this.syncCtl();
      this.syncInfo();
      if (was) this.togglePlay();
    };
    this.vol.value = String(this.prefs.volume);
    this.vol.oninput = () => {
      this.prefs.volume = Number(this.vol.value);
      this.audio.volume = this.prefs.volume;
      this.sync.volume = this.prefs.volume;
      this.savePrefs();
    };
    q<HTMLButtonElement>('.files-insert').onclick = () => void this.insertSelected();
    this.audio.volume = this.prefs.volume;
    this.audio.onended = this.audio.onpause = () => this.syncCtl();
    this.audio.onplay = () => {
      this.syncCtl();
      this.animate();
    };
    this.wave.addEventListener('pointerdown', (e) => this.seek(e));

    this.filesInput = document.createElement('input');
    this.filesInput.type = 'file';
    this.filesInput.multiple = true;
    this.filesInput.accept = 'audio/*,.wav,.aif,.aiff,.mp3,.ogg,.flac,.m4a';
    this.dirInput = document.createElement('input');
    this.dirInput.type = 'file';
    this.dirInput.webkitdirectory = true;
    this.filesInput.hidden = this.dirInput.hidden = true;
    this.el.append(this.filesInput, this.dirInput);
    this.filesInput.onchange = () => void this.onPicked(this.filesInput, false);
    this.dirInput.onchange = () => void this.onPicked(this.dirInput, true);

    this.installListGestures();
    this.installResize();
    this.list.addEventListener('keydown', (e) => this.onKey(e));
    this.syncCtl();
    this.drawWave();
  }

  get isOpen(): boolean {
    return !this.el.classList.contains('hidden');
  }

  /** Beim Start wieder öffnen, wenn er beim letzten Mal offen war */
  get wasOpen(): boolean {
    return this.prefs.open;
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else void this.open();
  }

  async open(): Promise<void> {
    this.el.classList.remove('hidden');
    this.applySize();
    this.prefs.open = true;
    this.savePrefs();
    this.host.layout();
    // Die Wellenform-Anzeige hat erst nach dem Einblenden eine Größe
    requestAnimationFrame(() => this.drawWave());
    if (!this.places.length) await this.loadPlaces();
    else this.renderAll();
  }

  close(): void {
    this.stopPreview();
    this.el.classList.add('hidden');
    this.prefs.open = false;
    this.savePrefs();
    this.host.layout();
  }

  /** Breite (quer) bzw. Höhe (hochkant) für main.ts */
  get size(): { width: number; height: number } {
    return { width: this.prefs.width, height: this.prefs.height };
  }

  private applySize(): void {
    // Nie mehr als die Hälfte der Breite: die Spuren brauchen den Platz
    const w = Math.round(Math.min(Math.max(190, this.prefs.width), Math.max(190, window.innerWidth * 0.5)));
    const h = Math.min(0.7, Math.max(0.25, this.prefs.height));
    const main = this.el.parentElement;
    main?.style.setProperty('--files-w', `${w}px`);
    main?.style.setProperty('--files-h', `${Math.round(h * 100)}%`);
  }

  private savePrefs(): void {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
    } catch {
      // Speicher voll: Einstellungen sind nicht wichtig
    }
  }

  // ---------- Orte und Ordner ----------

  private async loadPlaces(): Promise<void> {
    const out: Place[] = [];
    if (isDesktop()) {
      out.push(...(await nativePlaces({ places: native.filePlaces, list: native.fileList, read: native.fileRead })));
    } else {
      const lib = await libraryPlace();
      if (lib) out.push(lib);
      out.push(...(await linkedPlaces()));
    }
    // Ordner nur im Speicher (Fallback) bleiben, bis die App zugeht
    out.push(...this.places.filter((p) => p.kind === 'memory'));
    this.places = out;
    this.renderAll();
  }

  private async enter(folder: FolderItem, place?: Place): Promise<void> {
    if (place) {
      if (place.locked && (await place.locked())) {
        // Nach einem Neustart muss der Browser den Zugriff auf den Ordner erneut erlauben
        if (!(await place.unlock?.())) return this.app.setStatus(`Kein Zugriff auf ${place.name}`);
      }
      this.place = place;
      this.stack = [folder];
    } else this.stack.push(folder);
    this.filter = this.search.value = '';
    await this.loadItems();
  }

  private back(): void {
    if (!this.stack.length) return;
    this.stack.pop();
    if (!this.stack.length) this.place = null;
    this.filter = this.search.value = '';
    void this.loadItems();
  }

  private get folder(): FolderItem | null {
    return this.stack[this.stack.length - 1] ?? null;
  }

  private async loadItems(): Promise<void> {
    const gen = ++this.listGen;
    const f = this.folder;
    if (!f) {
      this.items = [];
      this.renderAll();
      return;
    }
    this.list.innerHTML = '<div class="files-empty">Lese Ordner…</div>';
    this.renderNav();
    try {
      const items = await f.list();
      if (gen !== this.listGen) return;
      this.items = items;
    } catch (e) {
      if (gen !== this.listGen) return;
      console.error(e);
      this.items = [];
      this.app.setStatus(`Ordner nicht lesbar: ${(e as Error).message}`);
    }
    this.renderAll();
  }

  private renderAll(): void {
    this.renderNav();
    this.renderList();
  }

  private renderNav(): void {
    const f = this.folder;
    this.el.classList.toggle('at-places', !f);
    this.crumb.textContent = f ? this.stack.map((x) => x.name).join(' › ') : 'DATEIEN · ORTE';
    this.crumb.title = this.crumb.textContent;
    // Die Anzeige soll das Ende des Pfads zeigen (den aktuellen Ordner)
    this.crumb.scrollLeft = this.crumb.scrollWidth;
    this.actions.innerHTML = '';
    const add = (label: string, title: string, fn: () => void) => {
      const b = document.createElement('button');
      b.className = 'files-act';
      b.textContent = label;
      b.title = title;
      b.onclick = fn;
      this.actions.append(b);
    };
    const lib = this.place?.kind === 'library' ? this.folder : this.places.find((p) => p.kind === 'library')?.folder;
    if (isDesktop()) {
      if (f && this.place && this.place.kind !== 'favorite') {
        const path = f.key.slice(3);
        const fav = loadFavorites().some((x) => x.path === path);
        add(fav ? '★' : '☆', fav ? 'Favorit entfernen' : 'Diesen Ordner als Favorit merken', () => this.toggleFavorite(f));
      }
    } else if (!f || this.place?.kind === 'library') {
      if (lib?.add) {
        add('+ DATEIEN', 'Audiodateien in die Bibliothek kopieren', () => this.filesInput.click());
        add('+ ORDNER', 'Ganzen Ordner in die Bibliothek kopieren', () => this.dirInput.click());
      } else if (!f) add('+ ORDNER', 'Ordner öffnen (bis die App zugeht)', () => this.dirInput.click());
      if (!f && canLinkFolders()) add('VERKNÜPFEN', 'Ordner auf dem Gerät verknüpfen (bleibt gespeichert)', () => void this.link());
    }
  }

  private renderList(): void {
    const f = this.folder;
    this.list.innerHTML = '';
    if (!f) {
      for (const p of this.places) {
        const row = this.row(ICON[p.kind], p.name, p.info ?? '', `place ${p.kind}`);
        row.dataset.place = p.id;
        this.list.append(row);
      }
      if (!this.places.length) this.empty(libraryWritable() || isDesktop() ? 'Keine Orte gefunden' : 'Mit + ORDNER einen Ordner mit Samples öffnen');
      return;
    }
    const shown = this.filter ? this.items.filter((i) => i.name.toLowerCase().includes(this.filter)) : this.items;
    shown.forEach((it) => {
      const m = it.kind === 'file' ? this.meta.get(it.key) : undefined;
      const sub = it.kind === 'dir' ? '' : m ? formatDuration(m.duration) : formatSize(it.size);
      const row = this.row(it.kind === 'dir' ? ICON.dir : ICON.file, it.name, sub, it.kind === 'dir' ? 'dir' : 'file');
      row.dataset.key = it.key;
      if (it.kind === 'file') {
        const grip = document.createElement('span');
        grip.className = 'files-grip';
        grip.innerHTML = ICON.grip;
        grip.title = 'Auf eine Spur ziehen';
        row.append(grip);
        if (it === this.selected) row.classList.add('sel');
      }
      this.list.append(row);
    });
    if (!shown.length) {
      if (this.filter) this.empty('Nichts gefunden');
      else if (this.place?.kind === 'library' && this.stack.length === 1) this.empty('Noch leer: mit + DATEIEN oder + ORDNER Samples hineinkopieren');
      else this.empty('Keine Audiodateien in diesem Ordner');
    }
  }

  private empty(text: string): void {
    const d = document.createElement('div');
    d.className = 'files-empty';
    d.textContent = text;
    this.list.append(d);
  }

  private row(icon: string, name: string, sub: string, cls: string): HTMLElement {
    const row = document.createElement('div');
    row.className = `files-row ${cls}`;
    row.setAttribute('role', 'option');
    row.innerHTML = `<i>${icon}</i><span class="fr-name"></span><small></small>`;
    row.querySelector('.fr-name')!.textContent = name;
    row.querySelector('small')!.textContent = sub;
    return row;
  }

  private itemOf(row: HTMLElement): Item | undefined {
    return this.items.find((i) => i.key === row.dataset.key);
  }

  private async link(): Promise<void> {
    try {
      const p = await linkFolder();
      if (!p) return;
      if (!this.places.some((x) => x.id === p.id)) this.places.push(p);
      await this.enter(p.folder, p);
    } catch (e) {
      this.app.setStatus(`Ordner nicht verknüpft: ${(e as Error).message}`);
    }
  }

  private toggleFavorite(f: FolderItem): void {
    const path = f.key.slice(3);
    const favs = loadFavorites();
    if (favs.some((x) => x.path === path)) saveFavorites(favs.filter((x) => x.path !== path));
    else saveFavorites([...favs, { name: f.name, path }]);
    void this.loadPlaces().then(() => this.renderNav());
  }

  /** Dateien bzw. Ordner aus dem Auswahldialog: in die Bibliothek kopieren oder nur anzeigen */
  private async onPicked(input: HTMLInputElement, dir: boolean): Promise<void> {
    const files = Array.from(input.files ?? []).map((file) => ({ file, path: dir ? file.webkitRelativePath || file.name : file.name }));
    input.value = '';
    if (!files.length || this.busy) return;
    const lib = this.place?.kind === 'library' ? this.folder : this.places.find((p) => p.kind === 'library')?.folder;
    if (!lib?.add) {
      // Ohne Bibliothek: den Ordner nur bis zum Schließen der App anzeigen
      const name = dir ? (files[0].path.split('/')[0] ?? 'Ordner') : 'Dateien';
      const p = memoryPlace(name, files, (gone) => (this.places = this.places.filter((x) => x !== gone)));
      this.places.push(p);
      await this.enter(p.folder, p);
      return;
    }
    this.busy = true;
    try {
      const n = await lib.add(files, (done, total) => this.app.setStatus(`Kopiere in die Bibliothek: ${done} / ${total}`, true));
      this.app.setStatus(n ? `${n} ${n === 1 ? 'Datei' : 'Dateien'} in der Bibliothek` : 'Keine Audiodateien dabei');
      void navigator.storage?.persist?.();
    } catch (e) {
      console.error(e);
      const full = (e as Error).name === 'QuotaExceededError';
      this.app.setStatus(full ? 'Speicher voll: nicht alle Dateien kopiert' : `Kopieren fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
    if (this.place?.kind !== 'library') {
      const p = this.places.find((x) => x.kind === 'library')!;
      await this.enter(p.folder, p);
    } else await this.loadItems();
  }

  // ---------- Bedienung der Liste ----------

  private installListGestures(): void {
    let press: { id: number; x: number; y: number; row: HTMLElement; timer: number; mouse: boolean } | null = null;
    let suppressClick = false;
    let lastTap = { key: '', time: 0 };
    const cancel = () => {
      if (press) clearTimeout(press.timer);
      press = null;
    };
    this.list.addEventListener('pointerdown', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('.files-row');
      if (!row || e.button > 0) return;
      cancel();
      const mouse = e.pointerType === 'mouse';
      const item = this.itemOf(row);
      const onGrip = !!(e.target as HTMLElement).closest('.files-grip');
      if (item?.kind === 'file' && onGrip) {
        e.preventDefault();
        void this.startDrag(item, e);
        return;
      }
      press = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        row,
        mouse,
        timer: window.setTimeout(() => {
          // Langes Drücken: Datei hebt sich zum Ziehen; Ordner und Orte zeigen ihr Menü
          const p = press;
          press = null;
          if (!p) return;
          suppressClick = true;
          const it = this.itemOf(p.row);
          if (it?.kind === 'file') void this.startDrag(it, { clientX: p.x, clientY: p.y, pointerId: p.id });
          else void this.rowMenu(p.row);
        }, LIFT_MS),
      };
    });
    this.list.addEventListener('pointermove', (e) => {
      if (!press || e.pointerId !== press.id) return;
      const dx = e.clientX - press.x;
      const dy = e.clientY - press.y;
      const item = this.itemOf(press.row);
      // Maus: einfach losziehen. Finger quer: nach rechts zu den Spuren ziehen (hochkant scrollt die Liste)
      const sideways = !isPortrait() && Math.abs(dx) > 12 && Math.abs(dx) > 2 * Math.abs(dy);
      if (item?.kind === 'file' && ((press.mouse && Math.hypot(dx, dy) > 6) || sideways)) {
        cancel();
        suppressClick = true;
        void this.startDrag(item, e);
      } else if (Math.hypot(dx, dy) > 8) cancel();
    });
    this.list.addEventListener('pointerup', cancel);
    this.list.addEventListener('pointercancel', cancel);
    this.list.addEventListener('click', (e) => {
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      const row = (e.target as HTMLElement).closest<HTMLElement>('.files-row');
      if (!row) return;
      if (row.dataset.place) {
        const p = this.places.find((x) => x.id === row.dataset.place);
        if (p) void this.enter(p.folder, p);
        return;
      }
      const it = this.itemOf(row);
      if (!it) return;
      if (it.kind === 'dir') return void this.enter(it);
      // Doppeltipp: gleich auf die Spur
      const now = performance.now();
      if (lastTap.key === it.key && now - lastTap.time < 350) {
        lastTap = { key: '', time: 0 };
        void this.insertSelected();
        return;
      }
      lastTap = { key: it.key, time: now };
      void this.select(it, this.prefs.auto);
    });
    // Rechtsklick (Maus) = Menü wie langes Drücken
    this.list.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const row = (e.target as HTMLElement).closest<HTMLElement>('.files-row');
      if (row) void this.rowMenu(row);
    });
  }

  private async rowMenu(row: HTMLElement): Promise<void> {
    const place = this.places.find((x) => x.id === row.dataset.place);
    const item = this.itemOf(row);
    type Act = 'open' | 'forget' | 'delete' | 'insert';
    const items: { label: string; value: Act }[] = [];
    if (place) {
      items.push({ label: 'Öffnen', value: 'open' });
      if (place.forget) items.push({ label: place.kind === 'favorite' ? 'Favorit entfernen' : 'Aus der Liste nehmen', value: 'forget' });
    } else if (item) {
      if (item.kind === 'dir') items.push({ label: 'Öffnen', value: 'open' });
      else items.push({ label: 'Auf gewählte Spur', value: 'insert' });
      if (item.remove) items.push({ label: 'Aus der Bibliothek löschen', value: 'delete' });
    }
    if (!items.length) return;
    const act = await popupMenu(row, items, place?.name ?? item?.name);
    if (act === 'open') {
      if (place) await this.enter(place.folder, place);
      else if (item?.kind === 'dir') await this.enter(item);
    } else if (act === 'forget' && place?.forget) {
      await place.forget();
      this.places = this.places.filter((x) => x !== place);
      this.renderAll();
    } else if (act === 'insert' && item?.kind === 'file') {
      await this.select(item, false);
      await this.insertSelected();
    } else if (act === 'delete' && item?.remove) {
      if (!(await confirmDialog('Aus der Bibliothek löschen?', item.name, { ok: 'Löschen', danger: true }))) return;
      if (item === this.selected) this.deselect();
      await item.remove();
      await this.loadItems();
    }
  }

  private onKey(e: KeyboardEvent): void {
    const files = this.items.filter((i): i is FileItem => i.kind === 'file');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const i = this.selected ? files.indexOf(this.selected) : -1;
      const next = files[Math.min(files.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) void this.select(next, this.prefs.auto);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void this.insertSelected();
    } else if (e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      this.togglePlay();
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      this.back();
    }
  }

  // ---------- Vorhören ----------

  private deselect(): void {
    this.stopPreview();
    this.selected = null;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.audio.removeAttribute('src');
    this.drawWave();
    this.info.textContent = '';
    this.el.querySelector<HTMLElement>('.files-tempo')!.hidden = true;
  }

  private async select(item: FileItem, play: boolean): Promise<void> {
    const gen = ++this.selGen;
    this.stopPreview();
    this.selected = item;
    for (const r of this.list.querySelectorAll('.files-row.sel')) r.classList.remove('sel');
    const row = [...this.list.querySelectorAll<HTMLElement>('.files-row')].find((r) => r.dataset.key === item.key);
    row?.classList.add('sel');
    row?.scrollIntoView({ block: 'nearest' });
    this.info.textContent = item.name;
    this.drawWave();
    let file: File;
    try {
      file = await item.read();
    } catch (e) {
      if (gen === this.selGen) this.app.setStatus(`${item.name}: ${(e as Error).message}`);
      return;
    }
    if (gen !== this.selGen) return;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(file);
    this.audio.src = this.url;
    // SYNC braucht den dekodierten Klang (Web Audio); ohne SYNC spielt das <audio>-Element sofort.
    // Desktop: immer dekodiert über die native Engine, das <audio>-Element wäre bei ASIO stumm
    if (play && !this.prefs.sync && !isDesktop()) void this.audio.play().catch(() => {});
    if (file.size <= DECODE_MAX && !this.bufs.has(item.key)) {
      try {
        const buf = await this.app.engine.ctx.decodeAudioData(await file.arrayBuffer());
        this.keepBuf(item.key, buf);
        this.meta.set(item.key, { duration: buf.duration, channels: buf.numberOfChannels, rate: buf.sampleRate, peaks: overview(buf) });
        const small = row?.querySelector('small');
        if (small) small.textContent = formatDuration(buf.duration);
      } catch {
        // nicht dekodierbar: abspielen versucht es trotzdem
      }
    }
    if (gen !== this.selGen) return;
    this.syncInfo();
    this.drawWave();
    if (play && this.prefs.sync) await this.playSynced(item);
    else if (play && isDesktop()) this.playFree(item);
  }

  /** Ohne SYNC in der Desktop-App: frei über die native Engine. from: Startpunkt 0 … 1 */
  private playFree(item: FileItem, from = 0): void {
    const buf = this.bufs.get(item.key);
    if (!buf) {
      void this.audio.play().catch(() => {});
      return;
    }
    this.sync.play(buf, null, from * buf.duration, false);
    this.syncCtl();
    this.animate();
  }

  private keepBuf(key: string, buf: AudioBuffer): void {
    this.bufs.delete(key);
    this.bufs.set(key, buf);
    // Nur die letzten paar im Speicher (ein Ordner voller Loops wäre sonst schnell einige 100 MB)
    while (this.bufs.size > 8) this.bufs.delete(this.bufs.keys().next().value!);
  }

  private loopOf(item: FileItem): LoopInfo | null {
    const buf = this.bufs.get(item.key);
    const p = this.app.project;
    return buf ? loopInfo(item.name, buf.duration, p.beatsPerBar, p.bpm) : null;
  }

  /** Im Takt vorhören; Loops vorher aufs Session-Tempo dehnen. from: Startpunkt (0 … 1) ohne Playback */
  private async playSynced(item: FileItem, from = 0): Promise<void> {
    const buf = this.bufs.get(item.key);
    if (!buf) {
      // Zu groß zum Dekodieren: normal abspielen
      void this.audio.play().catch(() => {});
      return;
    }
    const gen = this.selGen;
    const bpm = this.app.project.bpm;
    const loop = this.loopOf(item);
    if (!loop) {
      this.sync.play(buf, null, from * buf.duration);
    } else {
      const f = warpFactor(loop.bpm, bpm);
      const key = `${item.key}@${bpm}`;
      let job = this.stretched.get(key);
      if (!job) {
        job = Math.abs(f - 1) < 1e-4 ? Promise.resolve(buf) : stretchBuffer(buf, f, loop.mode);
        this.stretched.set(key, job);
        while (this.stretched.size > 8) this.stretched.delete(this.stretched.keys().next().value!);
      }
      let st: AudioBuffer;
      try {
        st = await job;
      } catch (e) {
        this.stretched.delete(key);
        this.app.setStatus(`${item.name}: ${(e as Error).message}`);
        return;
      }
      // Inzwischen eine andere Datei gewählt oder gestoppt: nichts starten
      if (gen !== this.selGen || this.selected !== item) return;
      const len = (loop.beats * 60) / bpm;
      this.sync.play(st, len, from * len);
    }
    this.syncCtl();
    this.animate();
  }

  private get previewing(): boolean {
    return !this.audio.paused || this.sync.active;
  }

  private syncInfo(): void {
    const it = this.selected;
    if (!it) return;
    const m = this.meta.get(it.key);
    const loop = this.prefs.sync ? this.loopOf(it) : null;
    const bpm = this.app.project.bpm;
    // Loop: Originaltempo → Session-Tempo als eigenes Schild rechts (bleibt auch bei langen Namen lesbar)
    const tempo = this.el.querySelector<HTMLElement>('.files-tempo')!;
    tempo.hidden = !loop;
    tempo.textContent = loop ? `LOOP ${Math.round(loop.bpm)}${Math.abs(loop.bpm - bpm) > 0.01 ? ` → ${Math.round(bpm)}` : ''} BPM` : '';
    this.info.textContent = m ? `${it.name} · ${formatDuration(m.duration)} · ${m.channels === 1 ? 'MONO' : 'STEREO'}` : it.name;
    this.info.title = this.info.textContent;
  }

  private togglePlay(): void {
    if (!this.selected) return;
    if (this.previewing) this.stopPreview();
    else if (this.prefs.sync) void this.playSynced(this.selected);
    else if (isDesktop()) this.playFree(this.selected);
    else {
      this.audio.currentTime = 0;
      void this.audio.play().catch(() => {});
    }
  }

  stopPreview(): void {
    this.audio.pause();
    this.sync.stop();
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    // Kein Layout lesen, solange der Browser nicht zu sehen ist (wird aus dem Rendern gerufen)
    if (this.isOpen && !this.el.classList.contains('away')) this.drawWave();
  }

  private seek(e: PointerEvent): void {
    const m = this.selected && this.meta.get(this.selected.key);
    if (!m || !this.audio.src) return;
    const r = this.wave.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    if (this.prefs.sync && this.bufs.has(this.selected!.key)) {
      // Im Takt: läuft das Playback, bestimmt es die Stelle; sonst ab dem angetippten Punkt
      this.stopPreview();
      void this.playSynced(this.selected!, frac);
      return;
    }
    if (isDesktop() && this.bufs.has(this.selected!.key)) {
      this.stopPreview();
      this.playFree(this.selected!, frac);
      return;
    }
    this.audio.currentTime = frac * m.duration;
    void this.audio.play().catch(() => {});
  }

  private syncCtl(): void {
    const playing = this.previewing;
    this.playBtn.innerHTML = playing ? ICON.stop : ICON.play;
    this.playBtn.classList.toggle('on', playing);
    this.autoBtn.classList.toggle('on', this.prefs.auto);
    this.syncBtn.classList.toggle('on', this.prefs.sync);
    if (!playing) this.drawWave();
  }

  /** Läuft nur während des Vorhörens (sonst schläft die Anzeige) */
  private animate(): void {
    if (this.raf !== null) return;
    const step = () => {
      this.raf = null;
      // SYNC: Loop-Sprung/Start/Stopp des Playbacks verfolgen
      const syncing = this.sync.tick();
      if (this.audio.paused && !syncing) {
        this.syncCtl();
        return this.drawWave();
      }
      this.drawWave();
      this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  private drawWave(): void {
    const cv = this.wave;
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(111, 233, 255, 0.12)';
    g.fillRect(0, h / 2, w, 1);
    const m = this.selected && this.meta.get(this.selected.key);
    if (!m) {
      g.fillStyle = '#4b6c75';
      g.font = '10px Tahoma, sans-serif';
      g.textAlign = 'center';
      g.fillText(this.selected ? '' : 'Datei antippen zum Vorhören', w / 2, h / 2 + 3);
      return;
    }
    const n = m.peaks.length / 2;
    g.fillStyle = '#6fe9ff';
    for (let x = 0; x < w; x++) {
      const i = Math.floor((x / w) * n);
      const lo = m.peaks[i * 2];
      const hi = m.peaks[i * 2 + 1];
      const y0 = h / 2 - hi * (h / 2 - 2);
      const y1 = h / 2 - lo * (h / 2 - 2);
      g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
    const frac = this.sync.active ? this.sync.progress() : !this.audio.paused && m.duration > 0 ? this.audio.currentTime / m.duration : null;
    if (frac !== null) {
      const x = Math.round(frac * w);
      g.fillStyle = 'rgba(0, 0, 0, 0.45)';
      g.fillRect(0, 0, x, h);
      g.fillStyle = '#ffd54a';
      g.fillRect(x, 0, 1.5, h);
    }
  }

  // ---------- Auf die Spuren ----------

  private async insertSelected(): Promise<void> {
    const it = this.selected;
    if (!it) return this.app.setStatus('Erst eine Datei antippen');
    const file = await it.read();
    const t = this.app.track(this.app.ui.selectedTrackId);
    if (t && isInstrument(t)) await this.app.loadSampleFile(t.id, file);
    else await this.app.importFiles([file]);
  }

  private async startDrag(item: FileItem, e: { clientX: number; clientY: number; pointerId: number }): Promise<void> {
    if (this.selected !== item) void this.select(item, false);
    navigator.vibrate?.(15);
    const ghost = document.createElement('div');
    ghost.className = 'files-ghost';
    ghost.innerHTML = `<i>${ICON.file}</i><span></span>`;
    ghost.querySelector('span')!.textContent = item.name;
    document.body.append(ghost);
    this.el.classList.add('dragging');
    let target: DropTarget | null = null;
    let last = { x: e.clientX, y: e.clientY };
    const place = (x: number, y: number) => {
      last = { x, y };
      ghost.style.transform = `translate(${x + 14}px, ${y - 30}px)`;
      target = this.host.dropTarget(x, y, this.meta.get(item.key)?.duration ?? 2);
      ghost.classList.toggle('over', !!target);
    };
    place(e.clientX, e.clientY);
    // Finger ruht am Rand des Edit-Fensters: weiter scrollen
    const tick = window.setInterval(() => place(last.x, last.y), 50);
    // Ab jetzt gehört der Finger dem Ziehen: weder Liste noch Seite scrollen
    const noScroll = (ev: TouchEvent) => ev.cancelable && ev.preventDefault();
    document.addEventListener('touchmove', noScroll, { passive: false });
    try {
      (this.list as Element).setPointerCapture?.(e.pointerId);
    } catch {
      // Zeiger schon weg
    }
    const done = await new Promise<boolean>((resolve) => {
      const move = (ev: PointerEvent) => ev.pointerId === e.pointerId && place(ev.clientX, ev.clientY);
      const up = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        window.removeEventListener('keydown', esc, true);
        resolve(ev.type === 'pointerup');
      };
      const esc = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.stopPropagation();
        target = null;
        up(new PointerEvent('pointercancel', { pointerId: e.pointerId }));
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
      window.addEventListener('keydown', esc, true);
    });
    clearInterval(tick);
    document.removeEventListener('touchmove', noScroll);
    ghost.remove();
    this.el.classList.remove('dragging');
    this.host.clearDrop();
    const to = target as DropTarget | null;
    if (!done || !to) return;
    try {
      const file = await item.read();
      if (to.sampler && to.trackId) await this.app.loadSampleFile(to.trackId, file);
      else {
        await this.app.importFiles([file], { trackId: to.trackId, start: to.start });
      }
    } catch (err) {
      this.app.setStatus(`${item.name}: ${(err as Error).message}`);
    }
  }

  // ---------- Größe ----------

  private installResize(): void {
    const grip = this.el.querySelector<HTMLElement>('.files-resize')!;
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const main = this.el.parentElement!.getBoundingClientRect();
      const move = (ev: PointerEvent) => {
        if (isPortrait()) this.prefs.height = (main.bottom - ev.clientY) / main.height;
        else this.prefs.width = ev.clientX - main.left;
        this.applySize();
        this.host.layout();
      };
      const up = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        this.prefs.width = Math.min(Math.max(190, this.prefs.width), window.innerWidth * 0.5);
        this.prefs.height = Math.min(0.7, Math.max(0.25, this.prefs.height));
        this.savePrefs();
        this.drawWave();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  }
}

/** Übersicht für die Wellenform: PEAK_N min/max-Paare über alle Kanäle */
export function overview(buf: { length: number; numberOfChannels: number; getChannelData(c: number): Float32Array }, n = PEAK_N): Float32Array {
  const out = new Float32Array(n * 2);
  const len = buf.length;
  if (!len) return out;
  const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * len) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * len) / n));
    let lo = 0;
    let hi = 0;
    // Bei langen Dateien reicht jedes k-te Sample für die kleine Anzeige
    const step = Math.max(1, Math.floor((b - a) / 256));
    for (const d of chans) {
      for (let j = a; j < b; j += step) {
        const v = d[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    out[i * 2] = lo;
    out[i * 2 + 1] = hi;
  }
  return out;
}
