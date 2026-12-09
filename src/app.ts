// App-Zustand und alle Aktionen (Transport, Bearbeitung, Import/Export, Speichern).
import { AudioEngine } from './audio/engine';
import { download, encodeWav, renderMix } from './audio/export';
import { type Clip, type Project, type Track, MAX_TRACKS, createProject, createTrack, normalizeProject, uid } from './model';
import * as db from './storage/db';
import { BACKUP_EXT, decodeBackup, encodeBackup, referencedIds } from './storage/backup';
import { requestPersistence } from './storage/persist';
import { dropPeaks } from './audio/peaks';
import { clipAt, replaceRange, snapToBeat, splitClip, trimTake } from './clips';

export type Tool = 'grab' | 'select';
export type View = 'edit' | 'mix';

export interface UiState {
  view: View;
  tool: Tool;
  /** Grid-Modus: Clips rasten auf Taktschläge ein (wie "Grid" in Pro Tools). Sonst "Slip". */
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
    this.engine.sync(this.project);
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

  /** Projekt geändert: Engine nachziehen, UI aktualisieren, verzögert speichern. */
  changed(structural = false): void {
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

  track(id: string | null): Track | undefined {
    return this.project.tracks.find((t) => t.id === id);
  }

  // ---------- Transport ----------

  get position(): number {
    return this.engine.playing ? this.engine.position() : this.ui.cursor;
  }

  async togglePlay(): Promise<void> {
    if (this.loading) return this.setStatus('Aufnahmen werden noch geladen…');
    await this.engine.resume();
    if (this.engine.recording) return this.stop();
    if (this.engine.playing) this.stop();
    else {
      this.engine.play(this.project, this.ui.cursor);
      this.lockScreen(true);
      this.emit();
    }
  }

  async stop(): Promise<void> {
    if (this.engine.recording) await this.finishRecording();
    else if (this.engine.playing) this.engine.stop();
    // Wie in Pro Tools: nach Stop springt der Cursor zurück an den Startpunkt
    this.lockScreen(false);
    this.emit();
  }

  /** Cursor setzen; läuft die Wiedergabe, springt sie dorthin. */
  locate(t: number): void {
    this.ui.cursor = Math.max(0, t);
    if (this.engine.playing && !this.engine.recording) this.engine.play(this.project, this.ui.cursor);
    this.emit();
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
    try {
      this.recordFrom = this.ui.cursor;
      await this.engine.startRecording(this.project, this.ui.cursor, this.project.countIn);
      this.lockScreen(true);
      this.setStatus(`Aufnahme auf ${armed.name}…`, true);
    } catch (e) {
      console.error(e);
      this.setStatus('Kein Mikrofonzugriff: ' + (e as Error).message);
    }
  }

  private recordFrom = 0;

  private async finishRecording(): Promise<void> {
    const armed = this.project.tracks.find((t) => t.armed);
    const res = await this.engine.stopRecording(this.latencyMs());
    if (!res || !armed) return;
    const id = uid();
    this.engine.buffers.set(id, res.buffer);
    // Alles vor dem Aufnahmestartpunkt (Vorzähler, Latenz-Überhang) abschneiden
    const { start, offset, duration } = trimTake(res.start, res.buffer.duration, this.recordFrom);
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

  addTrack(): void {
    if (this.project.tracks.length >= MAX_TRACKS) {
      this.setStatus(`Maximal ${MAX_TRACKS} Spuren`);
      return;
    }
    const used = new Set(this.project.tracks.map((t) => t.name));
    let i = this.project.tracks.length;
    while (used.has(`Audio ${i + 1}`)) i++;
    const t = createTrack(i);
    this.project.tracks.push(t);
    this.ui.selectedTrackId = t.id;
    this.changed(true);
  }

  removeTrack(id: string): void {
    if (this.engine.playing) return;
    this.project.tracks = this.project.tracks.filter((t) => t.id !== id);
    if (this.ui.selectedTrackId === id) this.ui.selectedTrackId = this.project.tracks[0]?.id ?? null;
    this.changed(true);
    this.pruneAudio();
  }

  // ---------- Clips ----------

  findClip(id: string | null): { track: Track; clip: Clip } | null {
    for (const track of this.project.tracks) {
      const clip = track.clips.find((c) => c.id === id);
      if (clip) return { track, clip };
    }
    return null;
  }

  snap(t: number): number {
    return this.ui.grid ? snapToBeat(t, this.project.bpm) : t;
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
      clip.duration = left.duration;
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
    const keep = new Set<string>();
    for (const t of this.project.tracks) for (const c of t.clips) keep.add(c.bufferId);
    for (const id of [...this.engine.buffers.keys()]) if (!keep.has(id)) this.engine.buffers.delete(id);
    dropPeaks(keep);
    db.pruneAudio(keep).catch(() => {});
  }

  // ---------- Import / Export ----------

  async importFiles(files: FileList | File[]): Promise<void> {
    await this.engine.resume();
    let track = this.track(this.ui.selectedTrackId) ?? this.project.tracks[0];
    for (const file of Array.from(files)) {
      if (!track) {
        this.addTrack();
        track = this.project.tracks[this.project.tracks.length - 1];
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
    this.changed(true);
  }
}

function safeName(s: string): string {
  return s.replace(/[^\w\- äöüÄÖÜß]/g, '_');
}
