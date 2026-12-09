// App-Zustand und alle Aktionen (Transport, Bearbeitung, Import/Export, Speichern).
import { AudioEngine } from './audio/engine';
import { download, encodeWav, renderMix } from './audio/export';
import { type Clip, type Project, type Track, MAX_TRACKS, TRACK_WARN, createProject, createTrack, nextTrackIndex, normalizeProject, uid } from './model';
import * as db from './storage/db';
import { BACKUP_EXT, decodeBackup, encodeBackup, referencedIds } from './storage/backup';
import { requestPersistence } from './storage/persist';
import { dropPeaks } from './audio/peaks';
import { History } from './history';
import { MAX_REPEAT, clipAt, duplicateClip, duplicateStep, replaceRange, splitClip, trimTake } from './clips';
import { type GridSpec, type GridValue, gridStep, snapToGrid } from './grid';
import {
  type Marker,
  type Range,
  type Section,
  adjacentLocation,
  createMarker,
  createSection,
  loopStartPosition,
  normalizeRange,
} from './timeline';

export type Tool = 'grab' | 'select';
export type View = 'edit' | 'mix';

export interface UiState {
  view: View;
  tool: Tool;
  /** Grid-Modus: Clips rasten am Raster ein (wie "Grid" in Pro Tools, Wert in project.gridValue). Sonst "Slip". */
  grid: boolean;
  pxPerSec: number;
  selectedTrackId: string | null;
  selectedClipId: string | null;
  /** Edit-Cursor (Timeline-Position in s), hier startet die Wiedergabe */
  cursor: number;
}

type Listener = (structural: boolean) => void;

export class App {
  engine = new AudioEngine();
  project: Project = createProject();
  ui: UiState = {
    view: 'edit',
    tool: 'grab',
    grid: false,
    pxPerSec: 60,
    selectedTrackId: null,
    selectedClipId: null,
    cursor: 0,
  };
  status = '';
  private listeners: Listener[] = [];
  private saveTimer: number | null = null;
  /** Undo/Redo: Schnappschüsse des Session-Modells, siehe history.ts */
  private history = new History(this.project);
  private historyHolds = 0;
  private historyDirty = false;
  private wakeLock: WakeLockSentinel | null = null;

  /** true, solange beim Start noch Aufnahmen aus IndexedDB geladen werden */
  loading = false;

  /** Lädt nur die Session-Daten (schnell); die Aufnahmen folgen mit loadAudio(). */
  async init(): Promise<void> {
    try {
      const saved = await db.loadLastProject();
      if (saved) this.project = normalizeProject(saved);
    } catch (e) {
      console.warn('Session konnte nicht geladen werden', e);
    }
    this.ui.selectedTrackId = this.project.tracks[0]?.id ?? null;
    this.history.reset(this.project);
    this.engine.sync(this.project);
    // Bus-Kompressor und Limiter (AudioWorklet) nachladen; bis dahin ist der Master durchgeschaltet
    void this.engine.loadMasterDsp().then(() => this.engine.sync(this.project));
    // Ohne Dialog in Chrome; bleibt es abgelehnt, fragen wir nach Aufnahme/Import erneut
    void this.ensurePersistent();
  }

  /**
   * Lädt die Aufnahmen nach, während die Oberfläche schon steht. Wellenformen erscheinen
   * Spur für Spur; Wiedergabe und Aufnahme warten, bis alles da ist.
   */
  async loadAudio(): Promise<void> {
    const ids = [...referencedIds(this.project)].filter((id) => !this.engine.buffers.has(id));
    if (!ids.length) return;
    this.loading = true;
    let missing = 0;
    for (const [i, id] of ids.entries()) {
      this.setStatus(`Lade Aufnahmen ${i + 1}/${ids.length}…`);
      try {
        const buf = await db.loadAudio(id);
        if (buf) this.engine.buffers.set(id, buf);
        else missing++;
      } catch (e) {
        console.warn('Aufnahme konnte nicht geladen werden', id, e);
        missing++;
      }
      this.emit(true);
    }
    this.loading = false;
    this.setStatus(missing ? `${missing} Aufnahme(n) fehlen im Speicher` : '');
  }

  persisted = false;

  /** Bittet den Browser, die Session-Daten nicht bei Platzmangel zu löschen. */
  async ensurePersistent(): Promise<boolean> {
    if (!this.persisted) this.persisted = await requestPersistence();
    return this.persisted;
  }

  subscribe(fn: Listener): void {
    this.listeners.push(fn);
  }

  /** Benachrichtigt die Oberfläche. structural = Spuren/Clips haben sich geändert. */
  emit(structural = false): void {
    for (const l of this.listeners) l(structural);
  }

  /**
   * Projekt geändert: Undo-Schritt festhalten, Engine nachziehen, UI aktualisieren, verzögert
   * speichern. record=false nur für Undo/Redo selbst.
   */
  changed(structural = false, record = true): void {
    if (record) {
      if (this.historyHolds > 0) this.historyDirty = true;
      else this.commitHistory();
    }
    this.engine.sync(this.project);
    this.emit(structural);
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.save(), 600);
  }

  async save(): Promise<void> {
    try {
      await db.saveProject(this.project);
    } catch (e) {
      console.warn('Speichern fehlgeschlagen', e);
    }
  }

  // ---------- Undo / Redo ----------

  /**
   * Fasst alle Änderungen bis zum passenden releaseHistory() zu einem Undo-Schritt zusammen.
   * main.ts ruft das für jede Zeigergeste auf: einen Fader oder Knopf ziehen ist ein Schritt,
   * egal wie viele Zwischenwerte dabei entstehen.
   */
  holdHistory(): void {
    this.historyHolds++;
  }

  releaseHistory(): void {
    this.historyHolds = Math.max(0, this.historyHolds - 1);
    if (this.historyHolds === 0 && this.historyDirty) {
      this.commitHistory();
      this.emit();
    }
  }

  private commitHistory(): void {
    this.historyDirty = false;
    if (!this.history.commit(this.project)) return;
    // Verfallene Redo-Stände oder der älteste Undo-Schritt können Aufnahmen freigeben
    const keep = this.audioInUse();
    for (const id of this.engine.buffers.keys()) {
      if (!keep.has(id)) {
        this.pruneAudio();
        break;
      }
    }
  }

  get canUndo(): boolean {
    return this.history.canUndo || this.historyDirty;
  }

  get canRedo(): boolean {
    return this.history.canRedo && !this.historyDirty;
  }

  undo(): void {
    this.stepHistory(-1);
  }

  redo(): void {
    this.stepHistory(1);
  }

  private stepHistory(dir: 1 | -1): void {
    if (this.engine.recording) return this.setStatus('Während der Aufnahme nicht möglich');
    // Eine noch laufende Geste erst abschließen, sonst ginge sie beim Zurückspringen verloren
    this.commitHistory();
    const p = dir < 0 ? this.history.undo(this.project) : this.history.redo(this.project);
    if (!p) return this.setStatus(dir < 0 ? 'Nichts rückgängig zu machen' : 'Nichts zu wiederholen');
    const loopBefore = JSON.stringify(this.project.loop);
    this.project = p;
    if (!this.track(this.ui.selectedTrackId)) this.ui.selectedTrackId = p.tracks[0]?.id ?? null;
    if (!this.findClip(this.ui.selectedClipId)) this.ui.selectedClipId = null;
    if (JSON.stringify(p.loop) !== loopBefore) this.replay();
    this.status = '';
    this.changed(true, false);
    this.setStatus(dir < 0 ? 'Rückgängig' : 'Wiederholt');
  }

  /** Aufnahmen, die die Session oder ein Undo-/Redo-Stand noch braucht. */
  private audioInUse(): Set<string> {
    const keep = this.history.bufferIds();
    for (const t of this.project.tracks) for (const c of t.clips) keep.add(c.bufferId);
    return keep;
  }

  private statusTimer: number | null = null;

  /**
   * Zeigt eine Meldung oben rechts. Normale Meldungen verschwinden nach ein paar Sekunden,
   * sticky-Meldungen (laufende Vorgänge wie Aufnahme oder Import) bleiben, bis eine neue kommt.
   */
  setStatus(msg: string, sticky = false): void {
    this.status = msg;
    if (this.statusTimer !== null) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    if (!sticky && msg) {
      this.statusTimer = window.setTimeout(() => {
        this.statusTimer = null;
        if (this.status === msg) this.setStatus('', true);
      }, 4000);
    }
    this.emit();
  }

  /** MONO-Abhörschalter der Master-Sektion (nur Lautsprecher, wird nicht gespeichert) */
  toggleMono(): void {
    this.engine.mono = !this.engine.mono;
    this.emit();
  }

  track(id: string | null): Track | undefined {
    return this.project.tracks.find((t) => t.id === id);
  }

  // ---------- Transport ----------

  get position(): number {
    return this.engine.playing ? this.engine.position() : this.ui.cursor;
  }

  /** Loop-Bereich, falls Loop Playback aktiv ist. */
  private get activeLoop(): Range | null {
    return this.project.loopOn ? this.project.loop : null;
  }

  /**
   * Startet die Wiedergabe ab `from` (mit Loop, falls aktiv). Beim Drücken von Play beginnt
   * der Loop wie in Pro Tools am Loop-Anfang, außer der Cursor steht schon darin. Beim
   * Springen während der Wiedergabe (fromCursor=false) läuft sie ab dem Ziel in den Loop hinein.
   */
  private startPlayback(from: number, fromCursor = true): void {
    const loop = this.activeLoop;
    this.engine.play(this.project, loop && fromCursor ? loopStartPosition(from, loop) : from, loop);
  }

  async togglePlay(): Promise<void> {
    if (this.loading) return this.setStatus('Aufnahmen werden noch geladen…');
    await this.engine.resume();
    if (this.engine.recording) return this.stop();
    if (this.engine.playing) this.stop();
    else {
      this.startPlayback(this.ui.cursor);
      this.lockScreen(true);
      this.emit();
    }
  }

  async stop(): Promise<void> {
    this.clearPunchWatch();
    if (this.engine.recording) await this.finishRecording();
    else if (this.engine.playing) this.engine.stop();
    // Wie in Pro Tools: nach Stop springt der Cursor zurück an den Startpunkt
    this.lockScreen(false);
    this.emit();
  }

  /** Cursor setzen; läuft die Wiedergabe, springt sie dorthin. */
  locate(t: number): void {
    this.ui.cursor = Math.max(0, t);
    if (this.engine.playing && !this.engine.recording) this.startPlayback(this.ui.cursor, false);
    this.emit();
  }

  /** Läuft die Wiedergabe, mit geänderten Loop-Einstellungen an aktueller Stelle weiterspielen. */
  private replay(): void {
    if (this.engine.playing && !this.engine.recording) this.startPlayback(this.engine.position(), false);
  }

  rewindToStart(): void {
    if (this.engine.playing) return;
    this.ui.cursor = 0;
    this.emit();
  }

  nudge(bars: number): void {
    if (this.engine.playing) return;
    const bar = (60 / this.project.bpm) * this.project.beatsPerBar;
    const cur = Math.round(this.ui.cursor / bar) + bars;
    this.ui.cursor = Math.max(0, cur * bar);
    this.emit();
  }

  // ---------- Loop / Punch ----------

  get barLength(): number {
    return (60 / this.project.bpm) * this.project.beatsPerBar;
  }

  /** Loop-Bereich setzen (null löscht ihn). commit=false beim Ziehen, true beim Loslassen. */
  setLoop(range: Range | null, commit = true): void {
    this.project.loop = range ? normalizeRange(range.start, range.end) : null;
    if (!this.project.loop) this.project.loopOn = false;
    if (commit) {
      this.replay();
      this.changed();
    } else this.emit();
  }

  /**
   * Loop Playback an/aus. Gibt es noch keinen Bereich, nimmt es den gewählten Clip oder
   * vier Takte ab dem Takt unter dem Cursor.
   */
  toggleLoop(): void {
    const p = this.project;
    if (!p.loop) {
      const sel = this.findClip(this.ui.selectedClipId)?.clip;
      const bar = this.barLength;
      const from = Math.floor(this.ui.cursor / bar + 1e-6) * bar;
      p.loop = sel ? normalizeRange(sel.start, sel.start + sel.duration) : { start: from, end: from + 4 * bar };
      this.setStatus('Loop-Bereich: im Lineal aufziehen oder an den Enden ziehen');
    }
    p.loopOn = !p.loopOn && p.loop !== null;
    this.replay();
    this.changed();
  }

  togglePunch(): void {
    if (this.engine.recording) return;
    this.project.punch = !this.project.punch;
    if (this.project.punch && !this.project.loop) this.setStatus('Punch: erst einen Bereich im Lineal aufziehen');
    this.changed();
  }

  /** Punch-In aktiv und ein Bereich vorhanden. */
  get punchRange(): Range | null {
    return this.project.punch ? this.project.loop : null;
  }

  private punchTimer: number | null = null;

  private clearPunchWatch(): void {
    if (this.punchTimer !== null) clearInterval(this.punchTimer);
    this.punchTimer = null;
  }

  // ---------- Marker & Abschnitte ----------

  /** Marker an der aktuellen Position (Cursor bzw. Playhead) setzen. */
  addMarker(time = this.position): Marker {
    const m = createMarker(this.project.markers, this.snap(time));
    this.project.markers.push(m);
    this.setStatus(`${m.name} gesetzt`);
    this.changed();
    return m;
  }

  /** Abschnitt aus dem Loop-Bereich anlegen. */
  addSection(name: string, range = this.project.loop): Section | null {
    if (!range) {
      this.setStatus('Erst einen Bereich im Lineal aufziehen');
      return null;
    }
    const s = createSection(this.project.sections, name, range);
    this.project.sections.push(s);
    this.changed();
    return s;
  }

  removeMarker(id: string): void {
    this.project.markers = this.project.markers.filter((m) => m.id !== id);
    this.changed();
  }

  removeSection(id: string): void {
    this.project.sections = this.project.sections.filter((s) => s.id !== id);
    this.changed();
  }

  /** Zu einem Abschnitt springen: wird zum Loop-Bereich, Cursor an den Anfang (wie eine Memory Location mit Auswahl). */
  selectSection(s: Section): void {
    this.project.loop = { start: s.start, end: s.end };
    this.ui.cursor = s.start;
    if (this.engine.playing && !this.engine.recording) this.startPlayback(s.start);
    this.changed();
  }

  /** Zum nächsten/vorigen Marker oder Abschnittsanfang springen. */
  jumpLocation(dir: 1 | -1): void {
    const t = adjacentLocation(this.project.markers, this.project.sections, this.position, dir);
    if (t === null) this.setStatus(dir > 0 ? 'Kein Marker danach' : 'Kein Marker davor');
    else this.locate(t);
  }

  async toggleRecord(): Promise<void> {
    if (this.loading) return this.setStatus('Aufnahmen werden noch geladen…');
    await this.engine.resume();
    if (this.engine.recording) return this.stop();
    if (this.engine.playing) this.engine.stop();
    const armed = this.project.tracks.find((t) => t.armed);
    if (!armed) {
      this.setStatus('Erst eine Spur scharf schalten (REC am Kanalzug)');
      return;
    }
    const punch = this.punchRange;
    try {
      this.recordFrom = punch ? punch.start : this.ui.cursor;
      this.recordTo = punch ? punch.end : Infinity;
      // Punch-In läuft immer mit einem Takt Vorlauf, den man schon hört
      const preRoll = punch || this.project.countIn ? 1 : 0;
      await this.engine.startRecording(this.project, this.recordFrom, preRoll, this.project.countIn);
      this.lockScreen(true);
      if (punch) {
        this.setStatus(`Punch-In auf ${armed.name}: Takt ${this.barAt(punch.start)}–${this.barAt(punch.end)}`, true);
        // Am Ende des Bereichs automatisch stoppen
        this.punchTimer = window.setInterval(() => {
          if (this.engine.position() >= this.recordTo + 0.05) void this.stop();
        }, 30);
      } else this.setStatus(`Aufnahme auf ${armed.name}…`, true);
    } catch (e) {
      console.error(e);
      this.setStatus('Kein Mikrofonzugriff: ' + (e as Error).message);
    }
  }

  private recordFrom = 0;
  private recordTo = Infinity;

  /** Taktnummer (ab 1, mit Bruchteil) für Meldungen. */
  private barAt(t: number): string {
    const b = t / this.barLength + 1;
    return Math.abs(b - Math.round(b)) < 0.01 ? String(Math.round(b)) : b.toFixed(1);
  }

  private async finishRecording(): Promise<void> {
    const armed = this.project.tracks.find((t) => t.armed);
    const res = await this.engine.stopRecording(this.latencyMs());
    if (!res || !armed) return;
    const id = uid();
    this.engine.buffers.set(id, res.buffer);
    // Alles vor dem Aufnahmestartpunkt (Vorzähler, Latenz-Überhang) abschneiden
    const { start, offset, duration } = trimTake(res.start, res.buffer.duration, this.recordFrom, this.recordTo);
    if (duration <= 0.01) return;
    const n = armed.clips.length + 1;
    const clip: Clip = { id: uid(), bufferId: id, name: `${armed.name}_${String(n).padStart(2, '0')}`, start, offset, duration };
    this.replaceRange(armed, start, start + duration);
    armed.clips.push(clip);
    this.ui.selectedClipId = clip.id;
    this.ui.selectedTrackId = armed.id;
    await db.saveAudio(id, res.buffer);
    void this.ensurePersistent();
    this.setStatus(`Aufgenommen: ${clip.name} (${duration.toFixed(1)} s, Latenzausgleich ${this.latencyMs()} ms)`);
    this.changed(true);
  }

  latencyMs(): number {
    return this.project.latencyMs ?? this.engine.estimateLatencyMs();
  }

  toggleArm(trackId: string): void {
    if (this.engine.recording) return;
    // Mono-Aufnahme: immer nur eine Spur scharf
    for (const t of this.project.tracks) t.armed = t.id === trackId ? !t.armed : false;
    const anyArmed = this.project.tracks.some((t) => t.armed);
    if (anyArmed) {
      this.engine.resume().then(() => this.engine.openMic()).catch((e) => this.setStatus('Kein Mikrofonzugriff: ' + e.message));
    }
    // structural: Das Edit-Fenster zeichnet die Spurköpfe (R/S/M) nur bei strukturellen Änderungen neu
    this.changed(true);
  }

  private lockScreen(on: boolean): void {
    if (on && 'wakeLock' in navigator && !this.wakeLock) {
      navigator.wakeLock.request('screen').then((l) => (this.wakeLock = l)).catch(() => {});
    } else if (!on && this.wakeLock) {
      this.wakeLock.release().catch(() => {});
      this.wakeLock = null;
    }
  }

  // ---------- Spuren ----------

  addTrack(): Track | null {
    if (this.project.tracks.length >= MAX_TRACKS) {
      this.setStatus(`Maximal ${MAX_TRACKS} Spuren`);
      return null;
    }
    const t = createTrack(nextTrackIndex(this.project.tracks));
    this.project.tracks.push(t);
    this.ui.selectedTrackId = t.id;
    const n = this.project.tracks.length;
    // Weiche Grenze: nur ein Hinweis, die Spur wird trotzdem angelegt
    if (n === TRACK_WARN || (n > TRACK_WARN && n % 8 === 0)) {
      this.setStatus(`${n} Spuren: mit viel EQ und Kompressor kann es auf schwächeren Handys knacksen`);
    }
    this.changed(true);
    return t;
  }

  /** Spur samt Clips löschen. Während einer Aufnahme gesperrt. */
  removeTrack(id: string): boolean {
    if (this.engine.recording) {
      this.setStatus('Während der Aufnahme kann keine Spur gelöscht werden');
      return false;
    }
    const i = this.project.tracks.findIndex((t) => t.id === id);
    if (i < 0) return false;
    this.project.tracks.splice(i, 1);
    if (this.ui.selectedTrackId === id) {
      this.ui.selectedTrackId = this.project.tracks[Math.min(i, this.project.tracks.length - 1)]?.id ?? null;
    }
    if (this.ui.selectedClipId && !this.findClip(this.ui.selectedClipId)) this.ui.selectedClipId = null;
    this.changed(true);
    this.pruneAudio();
    return true;
  }

  // ---------- Clips ----------

  findClip(id: string | null): { track: Track; clip: Clip } | null {
    for (const track of this.project.tracks) {
      const clip = track.clips.find((c) => c.id === id);
      if (clip) return { track, clip };
    }
    return null;
  }

  get gridSpec(): GridSpec {
    const p = this.project;
    return { bpm: p.bpm, beatsPerBar: p.beatsPerBar, value: p.gridValue };
  }

  snap(t: number): number {
    return this.ui.grid ? snapToGrid(t, this.gridSpec) : t;
  }

  /** Rasterwert wählen; schaltet dabei in den Grid-Modus. Kein Undo-Schritt (siehe history.ts). */
  setGridValue(v: GridValue): void {
    this.project.gridValue = v;
    this.ui.grid = true;
    this.setStatus(`Grid ${v}`);
    this.changed();
  }

  /**
   * Gewählten Clip duplizieren ("Duplicate", Strg+D): die Kopie liegt direkt dahinter, im
   * Grid-Modus auf den nächsten Rasterschritt aufgerundet. times > 1 = "Repeat" (Alt+R).
   * Danach ist die letzte Kopie gewählt, so lässt sich mehrfach hintereinander duplizieren.
   */
  duplicateSelected(times = 1): void {
    if (this.engine.recording) return this.setStatus('Während der Aufnahme nicht möglich');
    const found = this.findClip(this.ui.selectedClipId);
    if (!found) return this.setStatus('Erst einen Clip wählen');
    const n = Math.max(1, Math.min(MAX_REPEAT, Math.floor(times)));
    const { track, clip } = found;
    const step = duplicateStep(clip.duration, this.ui.grid ? gridStep(this.gridSpec) : null);
    const res = duplicateClip(track.clips, clip, n, step);
    track.clips = res.clips;
    this.ui.selectedClipId = res.copies[res.copies.length - 1].id;
    this.setStatus(n === 1 ? 'Clip dupliziert' : `Clip ${n}× wiederholt`);
    this.changed(true);
  }

  /** Überschreibt einen Bereich auf einer Spur (wie beim Aufnehmen/Verschieben in Pro Tools). */
  replaceRange(track: Track, from: number, to: number, except?: string): void {
    track.clips = replaceRange(track.clips, from, to, except);
  }

  moveClip(clipId: string, start: number, trackId: string): void {
    const found = this.findClip(clipId);
    if (!found) return;
    const { track, clip } = found;
    clip.start = Math.max(0, start);
    const target = this.track(trackId) ?? track;
    if (target !== track) {
      track.clips = track.clips.filter((c) => c !== clip);
      target.clips.push(clip);
    }
    this.ui.selectedTrackId = target.id;
  }

  /** Nach dem Loslassen: andere Clips überschreiben, die vom verschobenen Clip verdeckt werden. */
  commitMove(clipId: string): void {
    const found = this.findClip(clipId);
    if (!found) return;
    this.replaceRange(found.track, found.clip.start, found.clip.start + found.clip.duration, clipId);
    this.changed(true);
  }

  /** Clip am Edit-Cursor trennen ("Separate" in Pro Tools). */
  splitAtCursor(): void {
    const t = this.ui.cursor;
    const tracks = this.ui.selectedClipId
      ? [this.findClip(this.ui.selectedClipId)?.track].filter(Boolean) as Track[]
      : this.project.tracks.filter((x) => x.id === this.ui.selectedTrackId);
    let did = false;
    for (const track of tracks) {
      const clip = clipAt(track.clips, t);
      if (!clip) continue;
      const [left, right] = splitClip(clip, t);
      track.clips[track.clips.indexOf(clip)] = left;
      track.clips.push(right);
      this.ui.selectedClipId = right.id;
      did = true;
    }
    if (did) this.changed(true);
    else this.setStatus('Kein Clip unter dem Cursor auf der gewählten Spur');
  }

  deleteSelectedClip(): void {
    const found = this.findClip(this.ui.selectedClipId);
    if (!found) return;
    found.track.clips = found.track.clips.filter((c) => c !== found.clip);
    this.ui.selectedClipId = null;
    this.changed(true);
    this.pruneAudio();
  }

  private pruneAudio(): void {
    // Gelöschte Clips bleiben per Undo erreichbar: ihre Aufnahmen erst freigeben, wenn kein Stand sie mehr braucht
    const keep = this.audioInUse();
    for (const id of [...this.engine.buffers.keys()]) if (!keep.has(id)) this.engine.buffers.delete(id);
    dropPeaks(keep);
    db.pruneAudio(keep).catch(() => {});
  }

  // ---------- Import / Export ----------

  async importFiles(files: FileList | File[]): Promise<void> {
    await this.engine.resume();
    // Ein Import ist ein Undo-Schritt, auch wenn er mehrere Dateien und neue Spuren umfasst
    this.holdHistory();
    let track: Track | undefined | null = this.track(this.ui.selectedTrackId) ?? this.project.tracks[0];
    for (const file of Array.from(files)) {
      if (!track) {
        track = this.addTrack();
        if (!track) break;
      }
      try {
        this.setStatus(`Importiere ${file.name}…`, true);
        const buf = await this.engine.ctx.decodeAudioData(await file.arrayBuffer());
        const id = uid();
        this.engine.buffers.set(id, buf);
        await db.saveAudio(id, buf);
        const start = this.ui.cursor;
        this.replaceRange(track, start, start + buf.duration);
        const clip: Clip = { id: uid(), bufferId: id, name: file.name.replace(/\.[^.]+$/, ''), start, offset: 0, duration: buf.duration };
        track.clips.push(clip);
        this.ui.selectedClipId = clip.id;
        this.setStatus(`Importiert: ${file.name}`);
      } catch (e) {
        console.error(e);
        this.setStatus(`${file.name} konnte nicht gelesen werden`);
      }
      // Bei mehreren Dateien auf die jeweils nächste Spur legen
      const idx = this.project.tracks.indexOf(track!);
      track = this.project.tracks[idx + 1];
    }
    void this.ensurePersistent();
    this.changed(true);
    this.releaseHistory();
  }

  // ---------- Backup ----------

  /** Speichert die ganze Session inkl. aller Aufnahmen verlustfrei als .fastdaw-Datei. */
  async exportBackup(): Promise<void> {
    if (this.engine.playing) await this.stop();
    this.setStatus('Backup wird erstellt…');
    const audio = [...referencedIds(this.project)].flatMap((id) => {
      const buf = this.engine.buffers.get(id);
      if (!buf) return [];
      const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
      return [{ id, sampleRate: buf.sampleRate, channels }];
    });
    const blob = encodeBackup(this.project, audio);
    const date = new Date().toISOString().slice(0, 10);
    const name = `${safeName(this.project.name || 'session')}_${date}${BACKUP_EXT}`;
    download(blob, name);
    this.setStatus(`Backup gespeichert: ${name} (${(blob.size / 1024 / 1024).toFixed(1)} MB)`);
  }

  /** Ersetzt die aktuelle Session durch ein Backup. Wirft bei ungültiger Datei. */
  async importBackup(file: File): Promise<void> {
    if (this.engine.playing) await this.stop();
    this.setStatus(`Lese ${file.name}…`);
    const { project, audio } = await decodeBackup(file);
    const buffers = new Map<string, AudioBuffer>();
    for (const a of audio) buffers.set(a.id, db.toAudioBuffer(a));
    // Erst alles Neue schreiben, dann das Alte aufräumen: bricht etwas ab, bleibt die alte Session lesbar
    for (const a of audio) await db.saveAudioData(a);
    const restored: Project = normalizeProject(project);
    await db.saveProject(restored);
    await db.deleteOtherProjects(restored.id);
    await db.pruneAudio(referencedIds(restored));
    this.engine.buffers.clear();
    dropPeaks(new Set(buffers.keys()));
    for (const [id, b] of buffers) this.engine.buffers.set(id, b);
    this.project = restored;
    this.ui.cursor = 0;
    this.ui.selectedClipId = null;
    this.ui.selectedTrackId = restored.tracks[0]?.id ?? null;
    void this.ensurePersistent();
    this.history.reset(restored);
    this.status = `Backup geladen: ${restored.name}`;
    this.changed(true);
  }

  async exportWav(): Promise<void> {
    if (!this.project.tracks.some((t) => t.clips.length)) {
      this.setStatus('Nichts zu exportieren');
      return;
    }
    this.setStatus('Bounce to Disk…', true);
    const mix = await renderMix(this.project, this.engine.buffers, this.engine.ctx.sampleRate);
    const name = safeName(this.project.name || 'mix');
    download(encodeWav(mix), `${name}.wav`);
    this.setStatus(`Exportiert: ${name}.wav`);
  }

  async newSession(): Promise<void> {
    if (this.engine.playing) await this.stop();
    await db.clearAll();
    this.engine.buffers.clear();
    dropPeaks(new Set());
    this.project = createProject();
    this.ui.cursor = 0;
    this.ui.selectedClipId = null;
    this.ui.selectedTrackId = this.project.tracks[0].id;
    this.history.reset(this.project);
    this.changed(true);
  }
}

function safeName(s: string): string {
  return s.replace(/[^\w\- äöüÄÖÜß]/g, '_');
}
