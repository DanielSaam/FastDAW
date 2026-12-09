// App-Zustand und alle Aktionen (Transport, Bearbeitung, Import/Export, Speichern).
import { AudioEngine } from './audio/engine';
import { download, encodeWav, renderMix } from './audio/export';
import { type Clip, type Project, type Track, MAX_TRACKS, createProject, createTrack, uid } from './model';
import * as db from './storage/db';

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

  async init(): Promise<void> {
    try {
      const saved = await db.loadLastProject();
      if (saved) {
        for (const t of saved.tracks) for (const c of t.clips) {
          if (!this.engine.buffers.has(c.bufferId)) {
            const buf = await db.loadAudio(c.bufferId);
            if (buf) this.engine.buffers.set(c.bufferId, buf);
          }
        }
        this.project = { ...createProject(), ...saved };
      }
    } catch (e) {
      console.warn('Session konnte nicht geladen werden', e);
    }
    this.ui.selectedTrackId = this.project.tracks[0]?.id ?? null;
    this.engine.sync(this.project);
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
    let start = res.start;
    let offset = 0;
    if (start < this.recordFrom) {
      offset = this.recordFrom - start;
      start = this.recordFrom;
    }
    const duration = res.buffer.duration - offset;
    if (duration <= 0.01) return;
    const n = armed.clips.length + 1;
    const clip: Clip = { id: uid(), bufferId: id, name: `${armed.name}_${String(n).padStart(2, '0')}`, start, offset, duration };
    this.replaceRange(armed, start, start + duration);
    armed.clips.push(clip);
    this.ui.selectedClipId = clip.id;
    this.ui.selectedTrackId = armed.id;
    await db.saveAudio(id, res.buffer);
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
    this.changed();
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
    if (!this.ui.grid) return t;
    const beat = 60 / this.project.bpm;
    return Math.round(t / beat) * beat;
  }

  /** Überschreibt einen Bereich auf einer Spur (wie beim Aufnehmen/Verschieben in Pro Tools). */
  replaceRange(track: Track, from: number, to: number, except?: string): void {
    const out: Clip[] = [];
    for (const c of track.clips) {
      const end = c.start + c.duration;
      if (c.id === except || end <= from || c.start >= to) {
        out.push(c);
        continue;
      }
      if (c.start < from) out.push({ ...c, duration: from - c.start });
      if (end > to) {
        const cut = to - c.start;
        out.push({ ...c, id: c.start < from ? uid() : c.id, start: to, offset: c.offset + cut, duration: end - to });
      }
    }
    track.clips = out;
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
      const clip = track.clips.find((c) => t > c.start + 0.005 && t < c.start + c.duration - 0.005);
      if (!clip) continue;
      const cut = t - clip.start;
      const right: Clip = { ...clip, id: uid(), start: t, offset: clip.offset + cut, duration: clip.duration - cut };
      clip.duration = cut;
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
    this.changed(true);
  }

  async exportWav(): Promise<void> {
    if (!this.project.tracks.some((t) => t.clips.length)) {
      this.setStatus('Nichts zu exportieren');
      return;
    }
    this.setStatus('Bounce to Disk…', true);
    const mix = await renderMix(this.project, this.engine.buffers, this.engine.ctx.sampleRate);
    const name = (this.project.name || 'mix').replace(/[^\w\- äöüÄÖÜß]/g, '_');
    download(encodeWav(mix), `${name}.wav`);
    this.setStatus(`Exportiert: ${name}.wav`);
  }

  async newSession(): Promise<void> {
    if (this.engine.playing) await this.stop();
    await db.clearAll();
    this.engine.buffers.clear();
    this.project = createProject();
    this.ui.cursor = 0;
    this.ui.selectedClipId = null;
    this.ui.selectedTrackId = this.project.tracks[0].id;
    this.changed(true);
  }
}
