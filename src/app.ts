// App-Zustand und alle Aktionen (Transport, Bearbeitung, Import/Export, Speichern).
import { type MonitorMode, toggledMode } from './monitoring';
import type { AudioEngine } from './audio/engine';
import { createEngine, nativeEngine } from './audio/create';
import { type WavBits, download, encodeWav } from './audio/export';
import { type TrackDrop, dropProblem, moveTrack } from './order';
import { type Clip, type Project, type Track, isInstrument, midiBufferId, MAX_NEST, MAX_TRACKS, TRACK_WARN, canNest, createFolder, createProject, createTrack, folderContents, folderMembers, inferStereo, insideFolder, legacyStereoIds, nextTrackIndex, normalizeMembership, normalizeProject, trackBufferIds, uid, visibleTracks } from './model';
import { MAX_GROUPS, type TrackGroup, clipsInRange, groupLetter, linkedTracks, relativeDb } from './groups';
import { bounceTarget, suffixName } from './bounce';
import * as db from './storage/db';
import { BACKUP_EXT, decodeBackup, encodeBackup, referencedIds } from './storage/backup';
import { type SessionInfo, copyName, mostRecent, uniqueName } from './sessions';
import { requestPersistence } from './storage/persist';
import { dropPeaks } from './audio/peaks';
import { resampleBuffer } from './audio/resample';
import { stretchBuffer } from './audio/stretchclient';
import { type ClipWarp, type WarpMode, bpmFromName, fmtBpm, guessMode, sameRender, scaleClipTimes, warpFactor, warpFactorOk } from './warp';
import { History } from './history';
import { MidiRenderer } from './midi/renderer';
import { LivePlayer } from './midi/live';
import { MidiInput } from './midi/input';
import { NoteRecorder, type TimedNote, placeNotes } from './midi/record';
import { SYNTH_PRESETS, createInstrument } from './midi/instrument';
import { createKoloss } from './midi/koloss/presets';
import { type MidiData, PPQ, secToTicks } from './midi/notes';
import { LoudnessStats } from './loudness';
import { MIN_COMP, type Take, compTake, loopPasses, nextTakeNumber, segmentAt, takeName } from './takes';
import { TakeSaver } from './recovery';
import {
  AUTO_MODE_LABEL,
  AUTO_PARAMS,
  AUTO_PARAM_LABEL,
  type AutoMode,
  type AutoParam,
  type AutoPoint,
  autoOn,
  clampValue,
  extractRange,
  pasteRange,
  staticValue,
  valueAt,
  writePass,
  writes,
} from './automation';
import { MAX_REPEAT, clipAt, duplicateClip, duplicateStep, replaceRange, splitClip, trimTake } from './clips';
import { type GridSpec, type GridValue, gridStep, snapToGrid } from './grid';
import { finishAllLearning } from './fx/learn';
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
/** Fenster: Edit, Mix und (nur im Hochformat) die Aufnahme-Ansicht */
export type View = 'edit' | 'mix' | 'rec';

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
  /** Track View im Edit-Fenster je Spur: Clips (fehlt) oder eine Automationslinie */
  autoView: Record<string, AutoParam>;
  /** Spuren, deren Take-Spuren (Loop-Aufnahme) im Edit-Fenster aufgeklappt sind */
  takesOpen: Record<string, boolean>;
}

/** Eine laufende Automationsfahrt: ein Regler schreibt während der Wiedergabe. */
interface Pass {
  trackId: string;
  param: AutoParam;
  /** Geschriebene Werte seit Beginn der Fahrt bzw. seit dem letzten Loop-Sprung */
  pts: AutoPoint[];
  last: number;
  lastPos: number;
}

type Listener = (structural: boolean) => void;

/** Ein Clip, der über die Edit-Gruppe mitgeht, mit seiner Lage beim Anfassen */
export interface LinkedClip {
  clip: Clip;
  from: number;
}

/** Mitgehende Clips einer Ziehbewegung; from = Lage des angefassten Clips beim Anfassen */
export interface ClipLink {
  from: number;
  clips: LinkedClip[];
}

export class App {
  /** Web Audio im Browser, native Engine in der Desktop-App (audio/create.ts) */
  engine: AudioEngine = createEngine();
  /** Sichert die laufende Aufnahme alle paar Sekunden in IndexedDB (Absturz, Tab beendet) */
  private takeSaver = new TakeSaver();
  project: Project = createProject();
  ui: UiState = {
    view: 'edit',
    tool: 'grab',
    grid: false,
    pxPerSec: 60,
    selectedTrackId: null,
    selectedClipId: null,
    cursor: 0,
    autoView: {},
    takesOpen: {},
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

  /** Rechnet die Noten der MIDI-Clips mit dem Instrument ihrer Spur zu Audio (midi/renderer.ts) */
  readonly midi: MidiRenderer = this.createMidiRenderer();

  /** Live gespielte Instrumente (MIDI-Keyboard, Klaviatur) */
  readonly live = new LivePlayer(this.engine, this.midi);
  /** MIDI-Keyboards und -Controller */
  readonly midiIn = new MidiInput({
    noteOn: (p, v, at) => this.noteOn(p, v, at, null, true),
    noteOff: (p, at) => this.noteOff(p, at),
    devices: (names) => {
      this.setStatus(names.length ? `MIDI: ${names.join(', ')}` : 'MIDI: kein Keyboard angeschlossen');
      const t = names.length ? this.noteTarget : null;
      if (t) this.live.warm(t);
      this.emit();
    },
  });
  /** Welche Taste gerade auf welcher Spur klingt */
  private noteTracks = new Map<number, string>();
  /** Laufende Notenaufnahme */
  private noteRec: NoteRecorder | null = null;
  /** Noten der laufenden Aufnahme, schon in Clips gelegt (Loop-Durchläufe) */
  private noteRecCount = 0;
  private midiHint = false;

  /** MIDI-Eingang öffnen, sobald es eine Instrument-Spur gibt (fragt im Browser einmal nach) */
  private ensureMidi(): void {
    if (this.midiIn.state !== 'off' || !this.project.tracks.some(isInstrument)) return;
    void this.midiIn.start();
  }

  /** Spur, die das Keyboard spielt: die scharfe Instrument-Spur, sonst die ausgewählte */
  get noteTarget(): Track | null {
    const armed = this.project.tracks.find((t) => t.armed && !t.hidden && isInstrument(t));
    if (armed) return armed;
    const sel = this.ui.selectedTrackId ? this.track(this.ui.selectedTrackId) : undefined;
    return sel && isInstrument(sel) && !sel.hidden ? sel : null;
  }

  /** Projektzeit einer Taste, die zur Zeit at (performance.now) gedrückt wurde */
  private posAt(at: number): number {
    const late = Math.min(0.1, Math.max(0, (performance.now() - at) / 1000));
    return this.engine.position() - late;
  }

  /**
   * Taste gedrückt (MIDI-Keyboard oder Klaviatur auf dem Bildschirm). track = feste Spur
   * (Klaviatur der Piano Roll), sonst noteTarget. Nimmt auf, wenn die Spur scharf ist und läuft.
   */
  noteOn(p: number, v: number, at = performance.now(), track: Track | null = null, external = false): void {
    const t = track ?? this.noteTarget;
    if (!t?.instrument) {
      if (external && !this.midiHint) {
        this.midiHint = true;
        this.setStatus('MIDI: erst eine Instrument-Spur auswählen oder scharf schalten');
      }
      return;
    }
    const prev = this.noteTracks.get(p);
    if (prev) this.live.noteOff(prev, p);
    this.noteTracks.set(p, t.id);
    this.live.noteOn(t, p, v);
    if (this.noteRec && t.armed) this.noteRec.noteOn(p, v, this.posAt(at));
  }

  noteOff(p: number, at = performance.now()): void {
    const id = this.noteTracks.get(p);
    if (!id) return;
    this.noteTracks.delete(p);
    this.live.noteOff(id, p);
    if (this.noteRec && this.track(id)?.armed) this.noteRec.noteOff(p, this.posAt(at));
  }

  /** Gerade aufgenommene, noch nicht abgelegte Noten der Spur (Anzeige in der Piano Roll) */
  recordingNotes(trackId: string): { notes: TimedNote[]; held: number } | null {
    const rec = this.noteRec;
    if (!rec || !this.track(trackId)?.armed) return null;
    return { notes: rec.pending(this.engine.position()), held: rec.held };
  }

  /** Alle klingenden Tasten aus */
  allNotesOff(): void {
    this.midiIn.releaseAll();
    for (const p of [...this.noteTracks.keys()]) this.noteOff(p);
    this.live.allOff();
  }

  private createMidiRenderer(): MidiRenderer {
    const r = new MidiRenderer(this.engine);
    r.onReady = (added, replaced) => {
      // Neue Puffer: die Engine plant die Clips erst, wenn es sie gibt; ersetzte tauscht sie live aus
      if (added.length) this.engine.sync(this.project);
      if (replaced.length) this.engine.refreshBuffers(replaced);
      this.emit();
    };
    return r;
  }

  /** Lädt nur die Session-Daten (schnell); die Aufnahmen folgen mit loadAudio(). */
  async init(): Promise<void> {
    this.watchAudio();
    try {
      const saved = await db.loadLastProject();
      if (saved) {
        this.legacyStereo = legacyStereoIds(saved);
        this.project = normalizeProject(saved);
        this.lastSaved = JSON.stringify(this.project);
        await db.setLastProject(this.project.id);
      }
      // Auch eine frische Session gleich speichern, damit sie im Session-Browser steht
      else await this.save();
    } catch (e) {
      console.warn('Session konnte nicht geladen werden', e);
    }
    this.ui.selectedTrackId = visibleTracks(this.project)[0]?.id ?? null;
    this.history.reset(this.project);
    this.engine.sync(this.project);
    // Bus-Kompressor und Limiter (AudioWorklet) nachladen; bis dahin ist der Master durchgeschaltet
    void this.engine.loadMasterDsp().then(() => this.engine.sync(this.project));
    // Ohne Dialog in Chrome; bleibt es abgelehnt, fragen wir nach Aufnahme/Import erneut
    void this.ensurePersistent();
  }

  /**
   * Unterbrechungen von außen: Audio vom System angehalten, Eingang getrennt, Audiogerät
   * gewechselt. Wiedergabe bzw. Aufnahme stoppen sauber, der Take bleibt erhalten.
   */
  private watchAudio(): void {
    this.engine.onInterrupt = (reason) => {
      const wasRecording = this.engine.recording;
      void this.stop().then(() => this.setStatus(wasRecording ? `${reason}: Aufnahme beendet, der Take ist gespeichert` : `${reason}: Wiedergabe gestoppt`));
    };
    this.engine.onRecData = (data) => {
      this.takeSaver.push(data);
      if (this.takeSaver.waitingForStart) {
        const start = this.engine.recordingStart(this.latencyMs());
        if (start !== null) this.takeSaver.setStart(start);
      }
    };
    // Plugin im eigenen Fenster verstellt: speichern (ohne Rückgängig-Schritt)
    this.engine.onPluginsDirty = () => {
      if (this.saveTimer === null) this.saveTimer = window.setTimeout(() => void this.save(), 1500);
    };
    this.engine.onDropout = (total) => {
      const what = this.engine.recording ? 'Aufnahme' : 'Wiedergabe';
      this.setStatus(`⚠ ${total} Audio-Aussetzer bei der ${what}. Abhilfe: Session-Menü → Audio-Puffer größer stellen`);
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', () => {
      if (this.engine.micOpen || this.engine.playing) this.setStatus('Audiogerät gewechselt: vor der nächsten Aufnahme die Latenz neu messen');
    });
  }

  /**
   * Lädt die Aufnahmen nach, während die Oberfläche schon steht. Wellenformen erscheinen
   * Spur für Spur; Wiedergabe und Aufnahme warten, bis alles da ist.
   */
  async loadAudio(): Promise<void> {
    this.midi.sync(this.project);
    const ids = [...referencedIds(this.project)].filter((id) => !this.engine.buffers.has(id));
    if (!ids.length) {
      this.ensureMidi();
      return this.applyLegacyStereo();
    }
    this.loading = true;
    const gen = this.sessionGen;
    let missing = 0;
    for (const [i, id] of ids.entries()) {
      if (gen !== this.sessionGen) return;
      this.setStatus(`Lade Aufnahmen ${i + 1}/${ids.length}…`);
      try {
        let buf = await db.loadAudio(id);
        // Auf einem Gerät mit anderer Abtastrate entstanden: einmal sauber umrechnen, sonst
        // interpoliert der Browser beim Abspielen nur linear (dumpfe Höhen, Verzerrungen)
        if (buf && buf.sampleRate !== this.engine.ctx.sampleRate) buf = await resampleBuffer(buf, this.engine.ctx.sampleRate);
        if (gen !== this.sessionGen) return;
        if (buf) this.engine.buffers.set(id, buf);
        else missing++;
      } catch (e) {
        console.warn('Aufnahme konnte nicht geladen werden', id, e);
        missing++;
      }
      this.emit(true);
    }
    this.loading = false;
    // Sampler-Instrumente brauchen ihre Aufnahme, bevor sie Noten spielen können
    this.midi.sync(this.project);
    this.ensureMidi();
    this.setStatus(missing ? `${missing} Aufnahme(n) fehlen im Speicher` : '');
    this.applyLegacyStereo();
  }

  /** Spuren aus Sessions vor den Stereo-Spuren, deren Stereo-Status die Aufnahmen entscheiden */
  private legacyStereo: string[] = [];

  /**
   * Alte Sessions spielten Stereo-Dateien schon in Stereo ab: Spuren mit Stereo-Clips werden
   * darum beim ersten Laden zu Stereo-Spuren, damit nichts anders klingt. Kein Undo-Schritt.
   */
  private applyLegacyStereo(): void {
    const ids = this.legacyStereo;
    this.legacyStereo = [];
    if (!ids.length) return;
    if (inferStereo(this.project, ids, (id) => this.engine.buffers.get(id)?.numberOfChannels)) {
      this.history.reset(this.project);
      this.changed(true, false);
    }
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
    // Jeder Teil der Oberfläche für sich: wirft einer (z. B. ein Fenster mit unerwarteten Daten),
    // kommen die übrigen trotzdem auf Stand und die Animationsschleife wird geweckt. Sonst bliebe
    // alles stehen, bis ein Klick die Schleife weckt.
    for (const l of this.listeners) {
      try {
        l(structural);
      } catch (e) {
        this.reportError(e);
      }
    }
  }

  /** Letzte gemeldete Fehlermeldung (gleiche nicht dauernd wiederholen) */
  private lastError = '';

  /**
   * Unerwarteter Fehler: in die Konsole und sichtbar in die Statuszeile. In der Desktop-App gibt
   * es keine Konsole; so kann man den Fehler wenigstens ablesen und melden.
   */
  reportError(e: unknown): void {
    console.error(e);
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === this.lastError) return;
    this.lastError = msg;
    window.setTimeout(() => {
      if (this.lastError === msg) this.lastError = '';
    }, 10_000);
    this.status = `⚠ Interner Fehler: ${msg}`;
    // Nicht über setStatus/emit: der Fehler kam womöglich aus emit selbst
    this.onError?.(this.status);
  }

  /** Statuszeile direkt setzen, ohne die ganze Oberfläche neu zu zeichnen (siehe reportError) */
  onError: ((status: string) => void) | null = null;

  /**
   * Projekt geändert: Undo-Schritt festhalten, Engine nachziehen, UI aktualisieren, verzögert
   * speichern. record=false nur für Undo/Redo selbst.
   */
  changed(structural = false, record = true): void {
    // Jeder Schritt für sich abgesichert: ein Fehler in einem (MIDI, Engine, Instrument) darf
    // weder die übrigen noch das Neuzeichnen verhindern. Sonst wird z. B. das R einer Spur erst
    // beim nächsten Umschalten der Ansicht rot und Zähler und Meter stehen bis zum nächsten Klick.
    const step = (f: () => void) => {
      try {
        f();
      } catch (e) {
        this.reportError(e);
      }
    };
    // Vor dem Undo-Schritt: legt Puffer-ids neuer MIDI-Clips fest und entkoppelt kopierte Noten
    step(() => this.midi.sync(this.project));
    if (record) {
      if (this.historyHolds > 0) this.historyDirty = true;
      else step(() => this.commitHistory());
    }
    step(() => this.engine.sync(this.project));
    // Keine scharfe Spur mehr (gelöscht, ausgeblendet, Session gewechselt): Mikrofon schließen
    step(() => {
      if (this.engine.micOpen && !this.engine.recording && !this.engine.measuring && !this.project.tracks.some((t) => t.armed && !t.hidden && !t.instrument)) this.engine.closeMic();
    });
    step(() => this.ensureMidi());
    step(() => this.live.prune(new Set(this.project.tracks.filter(isInstrument).map((t) => t.id))));
    // Keyboard angeschlossen: Instrument der Zielspur schon laden, damit der erste Anschlag klingt
    step(() => {
      if (!this.midiIn.devices.length) return;
      const t = this.noteTarget;
      if (t) this.live.warm(t);
    });
    this.emit(structural);
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.save(), 600);
  }

  /** Zuletzt gespeicherter Stand: Unverändertes wird nicht neu geschrieben (Datum im Session-Browser bleibt). */
  private lastSaved = '';

  async save(): Promise<void> {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    // Aufnahmen, deren Speichern fehlschlug (Speicher voll), bei jeder Gelegenheit nachholen
    if (this.unsavedAudio.size) {
      const keep = this.audioInUse();
      for (const [id, buf] of [...this.unsavedAudio]) {
        if (!keep.has(id)) this.unsavedAudio.delete(id);
        else if (!(await this.persistAudio(id, buf))) break;
      }
      if (!this.unsavedAudio.size) {
        this.setStatus('Gespeichert: alle Aufnahmen sind wieder sicher');
        if (!this.engine.recording) await this.takeSaver.finish();
      }
    }
    // Desktop: was im Editor eines Plugins verstellt wurde, gehört ins Projekt
    await this.engine.flushPluginStates(this.project);
    const json = JSON.stringify(this.project);
    if (json === this.lastSaved) return;
    try {
      await db.saveProject(this.project);
      this.lastSaved = json;
    } catch (e) {
      console.warn('Speichern fehlgeschlagen', e);
      this.storageWarning();
    }
  }

  /** Aufnahmen, die nur im Arbeitsspeicher liegen, weil IndexedDB sie nicht nahm */
  private unsavedAudio = new Map<string, AudioBuffer>();
  private storageWarnedAt = 0;

  /**
   * Aufnahme in IndexedDB schreiben. Schlägt das fehl (meist: Speicher des Handys voll), bleibt
   * sie im Arbeitsspeicher spielbar, wird bei jedem Speichern erneut versucht, und der Nutzer
   * erfährt es, statt sie nach einem Neustart stillschweigend zu verlieren.
   */
  private async persistAudio(id: string, buf: AudioBuffer): Promise<boolean> {
    try {
      await db.saveAudio(id, buf);
      this.unsavedAudio.delete(id);
      return true;
    } catch (e) {
      console.warn('Aufnahme nicht gespeichert', e);
      this.unsavedAudio.set(id, buf);
      this.storageWarning();
      return false;
    }
  }

  /** Warnt (höchstens alle 30 s, force: sofort), dass gerade nichts dauerhaft gespeichert wird */
  private storageWarning(force = false): void {
    const now = Date.now();
    if (!force && now - this.storageWarnedAt < 30_000) return;
    this.storageWarnedAt = now;
    this.setStatus('⚠ Speichern fehlgeschlagen (Speicher voll?). Nicht neu laden: Platz schaffen oder Backup exportieren', true);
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
    const sel = this.track(this.ui.selectedTrackId);
    if (!sel || sel.hidden) this.ui.selectedTrackId = visibleTracks(p)[0]?.id ?? null;
    if (!this.findClip(this.ui.selectedClipId)) this.ui.selectedClipId = null;
    if (JSON.stringify(p.loop) !== loopBefore) this.replay();
    this.status = '';
    this.changed(true, false);
    this.setStatus(dir < 0 ? 'Rückgängig' : 'Wiederholt');
  }

  /**
   * Aufnahmen, die gerade gespeichert werden und noch an keinem Clip hängen (Bounce, Import).
   * Ohne diesen Schutz könnte ein Aufräumen während des Speicherns (jede Änderung kann eins
   * auslösen) sie wieder löschen, und der Clip zeigte danach auf fehlendes Audio.
   */
  private pendingAudio = new Set<string>();

  /**
   * Neue Aufnahme in Engine und IndexedDB ablegen. Sie bleibt vor pruneAudio geschützt, bis der
   * Aufrufer pendingAudio.delete(id) ruft (nachdem ein Clip sie benutzt oder es schiefging).
   */
  private async storeAudio(id: string, buf: AudioBuffer): Promise<void> {
    this.pendingAudio.add(id);
    this.engine.buffers.set(id, buf);
    await this.persistAudio(id, buf);
  }

  /** Aufnahmen, die die Session oder ein Undo-/Redo-Stand noch braucht. */
  private audioInUse(): Set<string> {
    const keep = this.history.bufferIds();
    for (const id of this.pendingAudio) keep.add(id);
    for (const t of this.project.tracks) for (const id of trackBufferIds(t)) keep.add(id);
    // Gerechnete Noten der MIDI-Clips (liegen nur im Arbeitsspeicher)
    for (const t of this.project.tracks) for (const c of t.clips) if (c.midi) keep.add(midiBufferId(c.id));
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

  // ---------- Mastering-Konsole: Lautheit und VERGLEICH ----------

  /** Lautheit hinter dem Limiter (was exportiert wird) und am Eingang der Master-Sektion */
  readonly loudOut = new LoudnessStats();
  readonly loudIn = new LoudnessStats();
  private loudPlaying = false;
  /** VERGLEICH: Pegel des unbearbeiteten Signals (dB), null = aus. Abhörschalter, nicht gespeichert. */
  compareDb: number | null = null;

  /** Jedes Bild: Messblöcke der Engine übernehmen. Gemessen wird nur, während der Transport läuft. */
  tickLoudness(): void {
    const b = this.engine.takeLoudness();
    const playing = this.engine.playing;
    // Start am Songanfang: neue Messung (wie RESET am Lautheitsmesser)
    if (playing && !this.loudPlaying && this.engine.position() < 0.2) this.resetLoudness();
    this.loudPlaying = playing;
    if (!playing) return;
    this.loudOut.push(b.out);
    this.loudIn.push(b.in);
  }

  resetLoudness(): void {
    this.loudOut.reset();
    this.loudIn.reset();
  }

  /**
   * VERGLEICH: ganze Master-Sektion umgehen. Das unbearbeitete Signal wird so angehoben bzw.
   * abgesenkt, dass es gleich laut ist (Short-Term-Lautheit vorher/nachher), damit man den Klang
   * und nicht die Lautstärke vergleicht.
   */
  toggleCompare(): void {
    if (this.compareDb !== null) this.compareDb = null;
    else {
      const o = this.loudOut.readout().shortTerm;
      const i = this.loudIn.readout().shortTerm;
      const d = Number.isFinite(o) && Number.isFinite(i) ? o - i : 0;
      this.compareDb = Math.round(Math.min(12, Math.max(-30, d)) * 10) / 10;
    }
    this.engine.setCompare(this.compareDb !== null, this.compareDb ?? 0);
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
      this.startWritePasses();
      this.lockScreen(true);
      this.emit();
    }
  }

  async stop(): Promise<void> {
    this.clearPunchWatch();
    this.finishAutomation();
    if (this.engine.recording) await this.finishRecording();
    else if (this.engine.playing) this.engine.stop();
    finishAllLearning(this);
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

  // ---------- Automation ----------

  private passes = new Map<string, Pass>();

  private passKey(trackId: string, param: AutoParam): string {
    return `${trackId}:${param}`;
  }

  /** Was Regler und Linie gerade zeigen: laufende Fahrt, sonst Linie an der Position, sonst statisch. */
  liveValue(t: Track, param: AutoParam): number {
    const pass = this.passes.get(this.passKey(t.id, param));
    if (pass) return pass.last;
    if (autoOn(t, param)) return valueAt(t.auto[param], this.position, param, staticValue(t, param));
    return staticValue(t, param);
  }

  /** Schreibt dieser Parameter gerade (Regler angefasst bzw. LATCH/WRITE)? */
  isWriting(trackId: string, param: AutoParam): boolean {
    return this.passes.has(this.passKey(trackId, param));
  }

  /** Laufende Fahrten (für die Anzeige der Linie im Edit-Fenster) */
  writingPoints(trackId: string, param: AutoParam): readonly AutoPoint[] | null {
    return this.passes.get(this.passKey(trackId, param))?.pts ?? null;
  }

  get automationWriting(): boolean {
    return this.passes.size > 0;
  }

  /** Kann die Spur gerade Automation schreiben? (TOUCH, LATCH, WRITE und die Wiedergabe läuft) */
  private canWrite(t: Track): boolean {
    return this.engine.playing && writes(t.auto.mode);
  }

  setAutoMode(trackId: string, mode: AutoMode): void {
    const t = this.track(trackId);
    if (!t || t.auto.mode === mode) return;
    // Wer nicht mehr schreiben darf, beendet seine Fahrt hier
    if (!writes(mode)) for (const param of AUTO_PARAMS) this.endPass(trackId, param);
    t.auto.mode = mode;
    this.setStatus(`${t.name}: Automation ${AUTO_MODE_LABEL[mode]}`);
    this.changed(true);
  }

  /** Linie eines Parameters ganz löschen. */
  clearAutomation(trackId: string, param: AutoParam): void {
    const t = this.track(trackId);
    if (!t || !t.auto[param].length) return;
    this.endPass(trackId, param);
    t.auto[param] = [];
    this.setStatus(`${t.name}: ${AUTO_PARAM_LABEL[param]}-Automation gelöscht`);
    this.changed(true);
  }

  /**
   * Regler angefasst bzw. losgelassen. In TOUCH endet die Fahrt beim Loslassen und der Regler
   * gleitet zur Linie zurück; in LATCH und WRITE schreibt er bis Stop weiter. Ist die Linie nur
   * im READ-Modus, gibt es einen Hinweis statt stiller Wirkungslosigkeit.
   */
  autoTouch(trackId: string, param: AutoParam, on: boolean): void {
    const t = this.track(trackId);
    if (!t) return;
    if (on) {
      if (this.canWrite(t)) {
        if (!this.passes.has(this.passKey(trackId, param))) this.startPass(t, param, this.liveValue(t, param));
      } else this.autoHint(t, param);
      return;
    }
    if (t.auto.mode === 'touch' && param !== 'mute') this.endPass(trackId, param);
  }

  /**
   * Neuer Reglerwert. Schreibt die Spur gerade, landet er in der Fahrt (und true kommt zurück);
   * sonst ist es eine normale Reglerbewegung und der Aufrufer ändert den statischen Wert.
   */
  autoInput(trackId: string, param: AutoParam, value: number): boolean {
    const t = this.track(trackId);
    if (!t || !this.canWrite(t)) return false;
    const pass = this.passes.get(this.passKey(trackId, param)) ?? this.startPass(t, param, this.liveValue(t, param));
    const v = clampValue(param, value);
    this.sample(pass, this.playPos(), v);
    this.engine.holdAuto(trackId, param, v);
    this.emit();
    return true;
  }

  /** Mute-Taste während einer Schreibfahrt: schaltet und hält (wie LATCH) bis Stop. */
  autoToggleMute(trackId: string): boolean {
    const t = this.track(trackId);
    if (!t) return false;
    if (!this.canWrite(t)) {
      if (autoOn(t, 'mute')) {
        this.autoHint(t, 'mute');
        return true;
      }
      return false;
    }
    return this.autoInput(trackId, 'mute', this.liveValue(t, 'mute') >= 0.5 ? 0 : 1);
  }

  private autoHint(t: Track, param: AutoParam): void {
    if (!autoOn(t, param)) return;
    this.setStatus(`${AUTO_PARAM_LABEL[param]} folgt der Automation (${AUTO_MODE_LABEL[t.auto.mode]}). Zum Schreiben TOUCH oder LATCH wählen und abspielen`);
  }

  private playPos(): number {
    return Math.max(0, this.engine.position());
  }

  private startPass(t: Track, param: AutoParam, v: number, pos = this.playPos()): Pass {
    const pass: Pass = { trackId: t.id, param, pts: [{ t: pos, v }], last: v, lastPos: pos };
    this.passes.set(this.passKey(t.id, param), pass);
    this.engine.holdAuto(t.id, param, v);
    return pass;
  }

  /** WRITE: ab Play schreiben alle Parameter der Spur, mit den Werten an der Startposition. */
  private startWritePasses(): void {
    for (const t of this.project.tracks) {
      if (t.auto.mode !== 'write') continue;
      for (const param of AUTO_PARAMS) this.startPass(t, param, this.liveValue(t, param));
    }
    if (this.passes.size) this.emit();
  }

  /** Sprung in der Wiedergabe (Loop-Ende, Locate): zurück oder deutlich nach vorn */
  private jumped(pass: Pass, pos: number): boolean {
    return pos < pass.lastPos - 0.05 || pos > pass.lastPos + 0.5;
  }

  private sample(pass: Pass, pos: number, v: number): void {
    if (this.jumped(pass, pos)) this.breakPass(pass, pos);
    pass.pts.push({ t: pos, v });
    pass.last = v;
    pass.lastPos = pos;
  }

  /** Das Bisherige übernehmen und an der neuen Position weiterschreiben. */
  private breakPass(pass: Pass, pos: number): void {
    const loop = this.engine.looping ? this.project.loop : null;
    // Beim Loop-Sprung bis ans Loop-Ende schreiben (der letzte Frame liegt knapp davor)
    const to = loop && pos < pass.lastPos && pass.lastPos > loop.end - 0.1 ? loop.end : pass.lastPos;
    this.commitPass(pass, to);
    pass.pts = [{ t: pos, v: pass.last }];
    pass.lastPos = pos;
  }

  private commitPass(pass: Pass, to: number): void {
    const t = this.track(pass.trackId);
    if (!t || !pass.pts.length) return;
    t.auto[pass.param] = writePass(t.auto[pass.param], pass.pts, to, pass.param, staticValue(t, pass.param));
  }

  /** Fahrt beenden: übernehmen, Regler folgt wieder der Linie. */
  private endPass(trackId: string, param: AutoParam): void {
    const key = this.passKey(trackId, param);
    const pass = this.passes.get(key);
    if (!pass) return;
    const pos = this.playPos();
    this.commitPass(pass, this.jumped(pass, pos) ? pass.lastPos : pos);
    this.passes.delete(key);
    this.engine.releaseAuto(trackId, param);
    this.changed(true);
  }

  /** Pro Frame während der Wiedergabe: Loop-Sprünge in laufenden Fahrten erkennen. */
  autoTick(): void {
    if (!this.passes.size || !this.engine.playing) return;
    const pos = this.playPos();
    let broke = false;
    for (const pass of this.passes.values()) {
      if (this.jumped(pass, pos)) {
        this.breakPass(pass, pos);
        broke = true;
      } else pass.lastPos = pos;
    }
    if (broke) this.changed(true);
  }

  /** Stop: alle Fahrten übernehmen. Nach einem WRITE-Durchlauf steht die Spur auf TOUCH (wie in Pro Tools). */
  private finishAutomation(): void {
    if (!this.passes.size) return;
    const pos = this.playPos();
    const wrote = new Set<string>();
    for (const pass of this.passes.values()) {
      this.commitPass(pass, this.jumped(pass, pos) ? pass.lastPos : pos);
      wrote.add(pass.trackId);
    }
    this.passes.clear();
    for (const t of this.project.tracks) if (wrote.has(t.id) && t.auto.mode === 'write') t.auto.mode = 'touch';
    this.changed(true);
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

  /** Loop-Bereich setzen und Loop Playback einschalten (null: Loop aus), z. B. "Clip loopen" in der Piano Roll */
  loopRange(range: Range | null): void {
    if (range) this.project.loop = normalizeRange(range.start, range.end);
    this.project.loopOn = !!range;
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
    if (armed.instrument) return this.startNoteRecording(armed);
    const punch = this.punchRange;
    // Loop-Aufnahme: mit Loop Playback läuft der Loop-Bereich immer wieder durch, jeder Durchlauf wird ein Take
    const loop = this.activeLoop;
    const range = loop ?? punch;
    try {
      this.recordFrom = range ? range.start : this.ui.cursor;
      this.recordTo = range ? range.end : Infinity;
      this.recordLoop = loop ? { ...loop } : null;
      // Punch-In und Loop-Aufnahme laufen immer mit einem Takt Vorlauf, den man schon hört
      const preRoll = range || this.project.countIn ? 1 : 0;
      // Sofort zeigen, dass etwas passiert (das Öffnen des Eingangs kann am Treiber dauern)
      this.setStatus(`Aufnahme startet auf ${armed.name}…`, true);
      await this.engine.startRecording(this.project, this.recordFrom, preRoll, this.project.countIn, armed.stereo ? 2 : 1, loop ? { trackId: armed.id, range: { ...loop } } : null);
      this.takeSaver.begin({
        sessionId: this.project.id,
        trackId: armed.id,
        trackName: armed.name,
        start: null,
        recordFrom: this.recordFrom,
        recordTo: Number.isFinite(this.recordTo) ? this.recordTo : null,
        sampleRate: this.engine.ctx.sampleRate,
        channels: this.engine.recordingChannels,
        startedAt: Date.now(),
        loop: this.recordLoop,
      });
      this.lockScreen(true);
      // Stereo-Spur, aber der Eingang liefert nur einen Kanal: mono auf beide Seiten
      const monoNote = armed.stereo && !this.engine.micStereo ? ' (Eingang nur mono)' : '';
      if (loop) {
        const label = `Loop-Aufnahme auf ${armed.name}: Takt ${this.barAt(loop.start)}–${this.barAt(loop.end)}${monoNote}`;
        const next = nextTakeNumber(armed.takes);
        this.setStatus(`${label}, Take ${next}…`, true);
        // Jeden Loop-Sprung mitzählen: der laufende Durchlauf wird Take n
        let pass = 0;
        let last = -Infinity;
        this.punchTimer = window.setInterval(() => {
          const pos = this.engine.position();
          if (pos < last - (loop.end - loop.start) / 2) {
            pass++;
            this.setStatus(`${label}, Take ${next + pass}…`, true);
          }
          last = pos;
        }, 50);
      } else if (punch) {
        this.setStatus(`Punch-In auf ${armed.name}: Takt ${this.barAt(punch.start)}–${this.barAt(punch.end)}${monoNote}`, true);
        // Am Ende des Bereichs automatisch stoppen
        this.punchTimer = window.setInterval(() => {
          if (this.engine.position() >= this.recordTo + 0.05) void this.stop();
        }, 30);
      } else this.setStatus(`Aufnahme auf ${armed.name}${monoNote}…`, true);
    } catch (e) {
      console.error(e);
      this.recordLoop = null;
      const msg = e instanceof Error ? e.message : String(e);
      this.setStatus(nativeEngine(this.engine) ? `Aufnahme ließ sich nicht starten: ${msg}` : 'Kein Mikrofonzugriff: ' + msg);
    }
  }

  private recordFrom = 0;
  private recordTo = Infinity;
  /** Loop-Bereich der laufenden Loop-Aufnahme, sonst null */
  private recordLoop: Range | null = null;

  /** Taktnummer (ab 1, mit Bruchteil) für Meldungen. */
  private barAt(t: number): string {
    const b = t / this.barLength + 1;
    return Math.abs(b - Math.round(b)) < 0.01 ? String(Math.round(b)) : b.toFixed(1);
  }

  /**
   * Noten aufnehmen (scharfe Instrument-Spur): wie bei Audio mit Vorlauf/Vorzähler, Punch und Loop.
   * Bei der Loop-Aufnahme landet jeder Durchlauf sofort im Clip (Overdub): im nächsten Durchlauf
   * hört man ihn schon.
   */
  private startNoteRecording(armed: Track): void {
    const loop = this.activeLoop;
    const punch = loop ? null : this.punchRange;
    const range = loop ?? punch;
    this.recordFrom = range ? range.start : this.ui.cursor;
    this.recordTo = punch ? punch.end : Infinity;
    this.recordLoop = loop ? { ...loop } : null;
    this.noteRecCount = 0;
    this.noteRec = new NoteRecorder({ from: this.recordFrom, to: this.recordTo, loop: this.recordLoop });
    const preRoll = range || this.project.countIn ? 1 : 0;
    this.engine.startNoteRecording(this.project, this.recordFrom, preRoll, this.project.countIn, this.recordLoop);
    this.lockScreen(true);
    const midiNote = this.midiIn.devices.length ? '' : ' (kein MIDI-Keyboard: Klaviatur der Piano Roll)';
    if (loop) {
      const label = `Noten-Loop auf ${armed.name}: Takt ${this.barAt(loop.start)}–${this.barAt(loop.end)}`;
      this.setStatus(`${label}, Durchlauf 1…${midiNote}`, true);
      let pass = 1;
      let last = -Infinity;
      this.punchTimer = window.setInterval(() => {
        const pos = this.engine.position();
        if (pos < last - (loop.end - loop.start) / 2) {
          pass++;
          this.noteRec?.wrap(pos);
          this.commitNotes(armed);
          this.setStatus(`${label}, Durchlauf ${pass}…`, true);
        }
        last = pos;
      }, 30);
    } else if (punch) {
      this.setStatus(`Noten-Punch auf ${armed.name}: Takt ${this.barAt(punch.start)}–${this.barAt(punch.end)}${midiNote}`, true);
      this.punchTimer = window.setInterval(() => {
        if (this.engine.position() >= this.recordTo + 0.05) void this.stop();
      }, 30);
    } else this.setStatus(`Noten-Aufnahme auf ${armed.name}…${midiNote}`, true);
  }

  /** Bisher gespielte Noten in die Spur legen (Loop-Durchlauf fertig oder Stop). Anzahl der Noten. */
  private commitNotes(t: Track): number {
    const rec = this.noteRec;
    if (!rec || !rec.notes.length) return 0;
    const notes = rec.notes.splice(0);
    const res = placeNotes(t.clips, notes, this.project.bpm, this.project.beatsPerBar, (start, duration) => {
      const id = uid();
      const c: Clip = { id, bufferId: midiBufferId(id), name: `${t.name} ${t.clips.length + 1}`, start, offset: 0, duration, midi: { notes: [] } };
      t.clips.push(c);
      return c;
    }, this.recordLoop);
    if (!res) return 0;
    this.noteRecCount += notes.length;
    this.ui.selectedClipId = res.clip.id;
    this.ui.selectedTrackId = t.id;
    this.changed(true);
    return notes.length;
  }

  private finishNoteRecording(): void {
    const rec = this.noteRec!;
    const armed = this.project.tracks.find((t) => t.armed && t.instrument);
    rec.finish(this.engine.position());
    // Gehaltene Tasten klingen weiter, werden aber nicht mehr aufgenommen
    if (armed) this.commitNotes(armed);
    const n = this.noteRecCount;
    this.noteRec = null;
    this.recordLoop = null;
    this.engine.stopNoteRecording();
    const clip = this.ui.selectedClipId && armed ? armed.clips.find((c) => c.id === this.ui.selectedClipId) : undefined;
    if (n && clip) this.setStatus(`Aufgenommen: ${n} ${n === 1 ? 'Note' : 'Noten'} in ${clip.name}`);
    else this.setStatus('Keine Noten gespielt');
  }

  private async finishRecording(): Promise<void> {
    if (this.noteRec) return this.finishNoteRecording();
    const armed = this.project.tracks.find((t) => t.armed);
    const res = await this.engine.stopRecording(this.latencyMs());
    this.takeSaver.flush();
    if (!res || !armed) {
      this.recordLoop = null;
      await this.takeSaver.finish();
      return;
    }
    const loop = this.recordLoop;
    this.recordLoop = null;
    if (loop) {
      const takes = await this.placeLoopTakes(armed, res.buffer, res.start, loop);
      await this.finishTakeBackup();
      this.engine.dropouts.check();
      const drops = this.engine.dropouts.total;
      const warn = drops > 0 ? `. ⚠ ${drops} Aussetzer während der Aufnahme: Takes anhören, ggf. Audio-Puffer größer stellen` : '';
      if (takes.length) {
        const nums = takes.length === 1 ? `Take ${takes[0].n}` : `Takes ${takes[0].n}–${takes[takes.length - 1].n}`;
        this.setStatus(`Aufgenommen: ${nums} auf ${armed.name}. Comp: Take-Spur antippen oder darüber wischen${warn}`);
      } else this.setStatus('Loop-Aufnahme zu kurz: kein Take');
      if (this.unsavedAudio.size) this.storageWarning(true);
      return;
    }
    const clip = await this.placeTake(armed, res.buffer, res.start, this.recordFrom, this.recordTo);
    // Erst wenn der Take sicher gespeichert ist, die Sicherung verwerfen
    await this.finishTakeBackup();
    this.engine.dropouts.check();
    const drops = this.engine.dropouts.total;
    const warn = drops > 0 ? `. ⚠ ${drops} Aussetzer während der Aufnahme: Take anhören, ggf. Audio-Puffer größer stellen` : '';
    if (clip) this.setStatus(`Aufgenommen: ${clip.name} (${clip.duration.toFixed(1)} s, Latenzausgleich ${this.latencyMs()} ms)${warn}`);
    if (this.unsavedAudio.size) this.storageWarning(true);
  }

  /**
   * Sicherung der Aufnahme löschen, sobald der Take in IndexedDB liegt. Ging das Speichern schief,
   * bleibt sie (einzige dauerhafte Kopie) und wird erst gelöscht, wenn save() alles nachgeholt hat.
   */
  private async finishTakeBackup(): Promise<void> {
    if (this.unsavedAudio.size) return;
    await this.takeSaver.finish();
  }

  /**
   * Loop-Aufnahme ablegen: jeder Durchlauf wird ein Take (Take-Spur unter der Spur), alle teilen
   * sich einen Buffer. Der letzte vollständige Durchlauf kommt in den Comp (wie in Pro Tools liegt
   * der zuletzt gesungene Take oben). Gibt die neuen Takes zurück.
   */
  private async placeLoopTakes(track: Track, buffer: AudioBuffer, takeAt: number, loop: Range): Promise<Take[]> {
    const passes = loopPasses(takeAt, buffer.duration, loop);
    if (!passes.length) return [];
    const id = uid();
    await this.storeAudio(id, buffer);
    let n = nextTakeNumber(track.takes);
    const takes: Take[] = passes.map((p) => {
      const k = n++;
      return { id: uid(), bufferId: id, name: takeName(track.name, k), n: k, start: p.start, offset: p.offset, duration: p.duration };
    });
    track.takes.push(...takes);
    const best = [...passes].reverse().findIndex((p) => p.complete);
    const top = takes[best < 0 ? takes.length - 1 : takes.length - 1 - best];
    track.clips = compTake(track.clips, top, top.start, top.start + top.duration, (b) => this.bufferLength(b));
    this.pendingAudio.delete(id);
    this.ui.takesOpen[track.id] = true;
    this.ui.selectedTrackId = track.id;
    this.ui.selectedClipId = null;
    void this.ensurePersistent();
    this.changed(true);
    return takes;
  }

  /** Länge eines geladenen Audiobuffers in s (0, wenn unbekannt) */
  private bufferLength(id: string): number {
    return this.engine.buffers.get(id)?.duration ?? 0;
  }

  // ---------- Takes und Comping ----------

  /** Take-Spuren einer Spur auf- oder zuklappen (nur Ansicht, nicht im Undo) */
  toggleTakes(trackId: string, open = !this.ui.takesOpen[trackId]): void {
    this.ui.takesOpen[trackId] = open;
    this.emit(true);
  }

  private findTake(trackId: string, takeId: string): { track: Track; take: Take } | null {
    const track = this.track(trackId);
    const take = track?.takes.find((t) => t.id === takeId);
    return track && take ? { track, take } : null;
  }

  /** Bereich [from, to) eines Takes in den Comp legen ("Swipe Comping") */
  compRange(trackId: string, takeId: string, from: number, to: number): boolean {
    if (this.engine.recording) return false;
    const f = this.findTake(trackId, takeId);
    if (!f) return false;
    const a = Math.max(from, f.take.start), b = Math.min(to, f.take.start + f.take.duration);
    if (b - a < MIN_COMP) return false;
    f.track.clips = compTake(f.track.clips, f.take, a, b, (id) => this.bufferLength(id));
    this.ui.selectedTrackId = trackId;
    this.ui.selectedClipId = null;
    this.changed(true);
    this.setStatus(`Comp: T${f.take.n} von ${a.toFixed(2)} bis ${b.toFixed(2)} s`);
    return true;
  }

  /** Den Comp-Abschnitt an Position t aus diesem Take nehmen (Take-Spur antippen) */
  compSegmentAt(trackId: string, takeId: string, t: number): boolean {
    const f = this.findTake(trackId, takeId);
    if (!f) return false;
    const seg = segmentAt(f.track.clips, f.take, t);
    return seg ? this.compRange(trackId, takeId, seg.start, seg.end) : false;
  }

  /** Ganzen Take in den Comp legen */
  compWholeTake(trackId: string, takeId: string): boolean {
    const f = this.findTake(trackId, takeId);
    return f ? this.compRange(trackId, takeId, f.take.start, f.take.start + f.take.duration) : false;
  }

  /** Take löschen (was davon im Comp liegt, bleibt) */
  deleteTake(trackId: string, takeId: string): void {
    if (this.engine.recording) return;
    const t = this.track(trackId);
    if (!t) return;
    t.takes = t.takes.filter((x) => x.id !== takeId);
    if (!t.takes.length) this.ui.takesOpen[trackId] = false;
    this.changed(true);
  }

  /** Alle Takes einer Spur löschen, der Comp bleibt als normale Clips */
  clearTakes(trackId: string): void {
    if (this.engine.recording) return;
    const t = this.track(trackId);
    if (!t || !t.takes.length) return;
    t.takes = [];
    this.ui.takesOpen[trackId] = false;
    this.changed(true);
  }

  /**
   * Legt einen Take als Clip auf die Spur: alles vor dem Aufnahmestartpunkt (Vorzähler,
   * Latenz-Überhang) und hinter dem Punch-Ende fällt weg, darunterliegendes Material wird ersetzt.
   */
  private async placeTake(track: Track, buffer: AudioBuffer, takeAt: number, from: number, to: number): Promise<Clip | null> {
    const { start, offset, duration } = trimTake(takeAt, buffer.duration, from, to);
    if (duration <= 0.01) return null;
    const id = uid();
    this.engine.buffers.set(id, buffer);
    const n = track.clips.length + 1;
    const clip: Clip = { id: uid(), bufferId: id, name: `${track.name}_${String(n).padStart(2, '0')}`, start, offset, duration };
    this.replaceRange(track, start, start + duration);
    track.clips.push(clip);
    this.ui.selectedClipId = clip.id;
    this.ui.selectedTrackId = track.id;
    await this.persistAudio(id, buffer);
    void this.ensurePersistent();
    this.changed(true);
    return clip;
  }

  /** Beim Start: Gibt es eine Aufnahme, die durch Absturz oder beendeten Tab nicht fertig wurde? */
  async pendingTake(): Promise<{ info: db.TakeInfo; channels: Float32Array[] } | null> {
    try {
      const take = await db.takeLoad();
      if (take && take.channels[0]?.length) return take;
      if (take) await db.takeClear();
    } catch (e) {
      console.warn('Aufnahme-Sicherung nicht lesbar', e);
    }
    return null;
  }

  /**
   * Gesicherte Aufnahme wiederherstellen: auf die ursprüngliche Spur, wenn diese Session sie noch
   * hat, sonst auf eine neue Spur. Ohne bekannte Startposition beginnt sie am Aufnahmestartpunkt.
   */
  async restoreTake(take: { info: db.TakeInfo; channels: Float32Array[] }): Promise<void> {
    const { info, channels } = take;
    const buffer = new AudioBuffer({ length: channels[0].length, numberOfChannels: channels.length, sampleRate: info.sampleRate });
    channels.forEach((c, i) => buffer.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    let track = info.sessionId === this.project.id ? this.track(info.trackId) : undefined;
    if (!track || track.kind === 'folder') {
      track = this.addTrack(channels.length === 2) ?? undefined;
      if (!track) return this.setStatus('Kein Platz für eine weitere Spur: Aufnahme bleibt gesichert');
      track.name = info.trackName.slice(0, 12);
    }
    if (info.loop) {
      const takes = await this.placeLoopTakes(track, buffer, info.start ?? info.loop.start, info.loop);
      await db.takeClear();
      this.setStatus(takes.length ? `Loop-Aufnahme wiederhergestellt: ${takes.length} Take${takes.length === 1 ? '' : 's'}` : 'Gesicherte Aufnahme war leer');
      return;
    }
    const clip = await this.placeTake(track, buffer, info.start ?? info.recordFrom, info.recordFrom, info.recordTo ?? Infinity);
    await db.takeClear();
    this.setStatus(clip ? `Aufnahme wiederhergestellt: ${clip.name} (${clip.duration.toFixed(1)} s)` : 'Gesicherte Aufnahme war leer');
  }

  /** Gesicherte Aufnahme verwerfen */
  async discardTake(): Promise<void> {
    await db.takeClear();
  }

  latencyMs(): number {
    return this.engine.latencyOverrideMs() ?? this.project.latencyMs ?? this.engine.estimateLatencyMs();
  }

  toggleArm(trackId: string): void {
    if (this.engine.recording) return;
    if (this.track(trackId)?.kind === 'folder') return;
    // Mono-Aufnahme: immer nur eine Spur scharf
    for (const t of this.project.tracks) t.armed = t.id === trackId ? !t.armed : false;
    const armed = this.project.tracks.find((t) => t.armed);
    this.allNotesOff();
    if (armed?.instrument) {
      // Instrument-Spur: kein Mikrofon, das Keyboard spielt sie
      void this.midiIn.start().then(() => {
        const names = this.midiIn.devices;
        if (this.midiIn.state === 'unsupported') this.setStatus(`${armed.name} scharf: dieser Browser kann kein MIDI, Klaviatur der Piano Roll nutzen`);
        else if (this.midiIn.state === 'denied') this.setStatus(`${armed.name} scharf: MIDI-Zugriff abgelehnt, Klaviatur der Piano Roll nutzen`);
        else this.setStatus(names.length ? `${armed.name} scharf: spielt mit ${names.join(', ')}` : `${armed.name} scharf: kein MIDI-Keyboard gefunden, Klaviatur der Piano Roll nutzen`);
      });
    } else if (armed) {
      this.engine.resume().then(() => this.engine.openMic(armed.stereo ? 2 : 1)).catch((e) => this.setStatus('Kein Mikrofonzugriff: ' + e.message));
    }
    // structural: Das Edit-Fenster zeichnet die Spurköpfe (R/S/M) nur bei strukturellen Änderungen neu
    this.changed(true);
  }

  /** Mithören über den Kanalzug der scharfen Spur (gilt für dieses Gerät) */
  setMonitorMode(mode: MonitorMode): void {
    this.engine.monitorMode = mode;
    const armed = this.project.tracks.find((t) => t.armed);
    const where = armed ? ` auf ${armed.name}` : ': erst eine Spur scharf schalten';
    if (mode === 'off') this.setStatus('Mithören aus');
    else this.setStatus(`Mithören ${mode === 'auto' ? 'Auto' : 'immer'}${where} (Kopfhörer!)`);
    this.emit(true);
  }

  /** Schnellschalter (IN am Kanalzug, Alt+I): aus ↔ zuletzt benutzter Modus */
  toggleMonitor(): void {
    this.setMonitorMode(toggledMode(this.engine.monitorMode));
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

  /** Neue Spur, mono oder stereo. after: direkt hinter dieser Spur einfügen, sonst am Ende. */
  addTrack(stereo = false, after?: Track): Track | null {
    if (this.project.tracks.length >= MAX_TRACKS) {
      this.setStatus(`Maximal ${MAX_TRACKS} Spuren`);
      return null;
    }
    const t = createTrack(nextTrackIndex(this.project.tracks), stereo);
    const i = after ? this.project.tracks.indexOf(after) : -1;
    if (i >= 0) {
      this.project.tracks.splice(i + 1, 0, t);
      // Direkt unter einem Ordner bzw. einer seiner Spuren: die neue Spur kommt mit in den Ordner
      t.folderId = after!.kind === 'folder' ? after!.id : after!.folderId;
    } else this.project.tracks.push(t);
    this.ui.selectedTrackId = t.id;
    const n = this.project.tracks.length;
    // Weiche Grenze: nur ein Hinweis, die Spur wird trotzdem angelegt
    if (n === TRACK_WARN || (n > TRACK_WARN && n % 8 === 0)) {
      this.setStatus(`${n} Spuren: mit viel EQ und Kompressor kann es auf schwächeren Handys knacksen`);
    }
    this.changed(true);
    return t;
  }

  /** MIDI-Clips bleiben bei einem Tempowechsel auf ihren Takten (Noten liegen in Ticks) */
  private rescaleMidi(from: number, to: number): void {
    const k = from / to;
    for (const t of this.project.tracks) {
      for (const c of t.clips) {
        if (!c.midi) continue;
        c.start *= k;
        c.offset *= k;
        c.duration *= k;
      }
    }
  }

  /** Neue Instrument-Spur mit dem eingebauten Synth (oder dem genannten Preset) */
  addInstrumentTrack(preset?: string, after?: Track): Track | null {
    if (this.project.tracks.length >= MAX_TRACKS) {
      this.setStatus(`Maximal ${MAX_TRACKS} Spuren`);
      return null;
    }
    const n = this.project.tracks.filter((t) => t.instrument).length + 1;
    this.holdHistory();
    // Ohne Angabe oder mit einem KOLOSS-Preset: der große Synth (klingt stereo)
    const simple = !!preset && SYNTH_PRESETS.some((p) => p.name === preset);
    const t = this.addTrack(!simple, after);
    if (t) {
      t.instrument = simple ? createInstrument(preset) : createKoloss(preset);
      t.name = `Synth ${n}`;
      this.changed(true);
    }
    this.releaseHistory();
    return t;
  }

  /**
   * Neuer, leerer MIDI-Clip auf einer Instrument-Spur, bars Takte lang ab start (s). Liefert den
   * Clip (ausgewählt) oder null.
   */
  createMidiClip(trackId: string, start: number, bars = 1, midi?: MidiData): Clip | null {
    const t = this.track(trackId);
    if (!t || !isInstrument(t)) return null;
    const p = this.project;
    const bar = (60 / p.bpm) * p.beatsPerBar;
    // Am Takt ausrichten, nicht über andere Clips legen
    const at = Math.max(0, Math.floor(start / bar + 1e-6) * bar);
    const len = bars * bar;
    const id = uid();
    const c: Clip = { id, bufferId: midiBufferId(id), name: `${t.name} ${t.clips.length + 1}`, start: at, offset: 0, duration: len, midi: midi ?? { notes: [] } };
    t.clips.push(c);
    this.ui.selectedClipId = c.id;
    this.ui.selectedTrackId = t.id;
    this.changed(true);
    return c;
  }

  /** Länge eines MIDI-Clips in Ticks (Ende des sichtbaren Bereichs ab Pattern-Anfang) */
  midiClipTicks(c: Clip): { from: number; to: number } {
    return { from: secToTicks(c.offset, this.project.bpm), to: secToTicks(c.offset + c.duration, this.project.bpm) };
  }

  /** Ticks eines Takts */
  get barTicks(): number {
    return PPQ * this.project.beatsPerBar;
  }

  /** Spur samt Clips löschen. Während einer Aufnahme gesperrt. */
  removeTrack(id: string): boolean {
    if (this.engine.recording) {
      this.setStatus('Während der Aufnahme kann keine Spur gelöscht werden');
      return false;
    }
    const i = this.project.tracks.findIndex((t) => t.id === id);
    if (i < 0) return false;
    // Ordner löschen: seine Spuren (und Unterordner) bleiben und rücken eine Ebene nach außen
    const gone = this.project.tracks[i];
    for (const m of folderMembers(this.project, id)) m.folderId = gone.folderId;
    this.project.tracks.splice(i, 1);
    if (this.ui.selectedTrackId === id) {
      const rest = this.project.tracks.slice(i).concat(this.project.tracks.slice(0, i).reverse());
      this.ui.selectedTrackId = rest.find((t) => !t.hidden)?.id ?? null;
    }
    if (this.ui.selectedClipId && !this.findClip(this.ui.selectedClipId)) this.ui.selectedClipId = null;
    delete this.ui.autoView[id];
    this.changed(true);
    this.pruneAudio();
    return true;
  }

  /** Spur auf mono oder stereo umstellen (wie das Umstecken auf einen Stereo-Kanalzug). */
  setTrackStereo(id: string, stereo: boolean): void {
    const t = this.track(id);
    if (!t || t.stereo === stereo) return;
    if (this.engine.recording) return this.setStatus('Während der Aufnahme nicht möglich');
    t.stereo = stereo;
    if (t.armed && !t.instrument) void this.engine.openMic(stereo ? 2 : 1).catch(() => {});
    this.setStatus(`${t.name}: ${stereo ? 'Stereo-Spur, Pan wirkt als Balance' : 'Mono-Spur, Stereo-Clips werden zusammengemischt'}`);
    this.changed(true);
  }

  /** Ausgeblendete Spuren (inaktiv) */
  get hiddenTracks(): Track[] {
    return this.project.tracks.filter((t) => t.hidden);
  }

  /** Spur ausblenden und inaktiv schalten: rechnet nicht mehr, bleibt aber in der Session. */
  hideTrack(id: string): void {
    const t = this.track(id);
    if (!t || t.hidden) return;
    if (this.engine.recording) return this.setStatus('Während der Aufnahme nicht möglich');
    if (t.kind === 'folder') return this.setStatus('Ordner lassen sich nicht ausblenden, nur zuklappen');
    if (visibleTracks(this.project).length <= 1) return this.setStatus('Die letzte sichtbare Spur bleibt stehen');
    this.deactivate(t);
    if (this.ui.selectedTrackId === id) this.ui.selectedTrackId = visibleTracks(this.project)[0]?.id ?? null;
    if (this.ui.selectedClipId && this.findClip(this.ui.selectedClipId)?.track === t) this.ui.selectedClipId = null;
    this.setStatus(`${t.name} ausgeblendet (inaktiv)`);
    this.changed(true);
  }

  private deactivate(t: Track): void {
    t.hidden = true;
    t.solo = false;
    t.armed = false;
    delete this.ui.autoView[t.id];
  }

  showTrack(id: string): void {
    const t = this.track(id);
    if (!t || !t.hidden) return;
    t.hidden = false;
    this.ui.selectedTrackId = t.id;
    this.setStatus(`${t.name} wieder eingeblendet${t.mute ? ' (stumm)' : ''}`);
    this.changed(true);
  }

  /** Läuft gerade ein Bounce in Place? */
  bouncing = false;

  /**
   * Bounce in Place: rendert die Spur mit allen Effekten (offline, schneller als Echtzeit) zu
   * einem neuen Clip. target 'new' legt dafür eine neue Spur direkt darunter an; 'same' setzt
   * das Ergebnis an die Stelle der Spur (Name, Sends, Platz im Mixer bleiben) und legt das
   * Original als Kopie darunter. Das Original bleibt stumm oder wird ausgeblendet (inaktiv),
   * so spart der Bounce Rechenzeit und lässt sich jederzeit zurückholen. Ein Undo-Schritt.
   */
  async bounceTrack(id: string, opts: { postFader: boolean; target: 'new' | 'same'; original: 'mute' | 'hide' }): Promise<Track | null> {
    const t = this.track(id);
    if (!t || !t.clips.length) {
      this.setStatus('Die Spur hat keine Clips');
      return null;
    }
    if (this.engine.recording || this.bouncing) {
      this.setStatus('Gerade nicht möglich');
      return null;
    }
    if (this.loading) {
      this.setStatus('Aufnahmen werden noch geladen…');
      return null;
    }
    if (this.project.tracks.length >= MAX_TRACKS) {
      this.setStatus(`Maximal ${MAX_TRACKS} Spuren`);
      return null;
    }
    this.bouncing = true;
    this.setStatus(`Bounce in Place: ${t.name}…`, true);
    let bufferId: string | null = null;
    const gen = this.sessionGen;
    try {
      await this.midi.idle();
      const res = await this.engine.renderTrack(this.project, t, { postFader: opts.postFader }, (f) => this.setStatus(`Bounce in Place: ${t.name}… ${Math.round(f * 100)} %`, true));
      if (!res || gen !== this.sessionGen) return null;
      bufferId = uid();
      await this.storeAudio(bufferId, res.buffer);
      void this.ensurePersistent();
      // Während Rendern und Speichern kann sich die Spur geändert haben (Undo, gelöscht) oder eine
      // andere Session ist offen (ein Duplikat hätte dieselben Spur-IDs)
      const src = gen === this.sessionGen ? this.track(id) : undefined;
      if (!src) return null;
      const bounced = bounceTarget(src, bufferId, res.buffer, res.start, opts.postFader);
      const original: Track = JSON.parse(JSON.stringify(src));
      let shown: Track;
      let orig: Track;
      if (opts.target === 'same') {
        // Ergebnis übernimmt die Spur (ID, Platz, Sends), das Original wandert als Kopie darunter
        orig = { ...original, id: uid(), name: suffixName(src.name, 'ORIG'), armed: false };
        shown = Object.assign(src, { ...bounced, id: src.id, name: src.name });
      } else {
        orig = src;
        shown = { ...bounced, id: uid(), name: suffixName(src.name, 'BNC') };
      }
      const at = this.project.tracks.indexOf(src);
      if (opts.target === 'same') this.project.tracks.splice(at + 1, 0, orig);
      else this.project.tracks.splice(at + 1, 0, shown);
      orig.mute = true;
      orig.solo = false;
      orig.armed = false;
      // Das stumme Original soll nicht über die Gruppe wieder angehen
      orig.groupId = null;
      if (opts.original === 'hide') this.deactivate(orig);
      this.ui.selectedTrackId = shown.id;
      this.ui.selectedClipId = shown.clips[0]?.id ?? null;
      this.setStatus(`Bounce fertig: ${shown.name}${res.buffer.numberOfChannels === 2 ? ' (stereo)' : ''}, Original ${opts.original === 'hide' ? 'ausgeblendet' : 'stumm'}`);
      this.changed(true);
      return shown;
    } catch (e) {
      console.error(e);
      this.setStatus('Bounce fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e)));
      return null;
    } finally {
      this.bouncing = false;
      if (bufferId) this.pendingAudio.delete(bufferId);
    }
  }

  // ---------- Gruppen ----------

  /** Mit der Spur verlinkte Spuren (Mix: Fader/Mute/Solo, Edit: Clips) */
  linked(t: Track, kind: 'mix' | 'edit'): Track[] {
    return linkedTracks(this.project.tracks, this.project.groups, t, kind);
  }

  group(id: string | null): TrackGroup | undefined {
    return this.project.groups.find((g) => g.id === id);
  }

  /** Gruppenbuchstabe einer Spur (a, b, …) oder '' */
  groupLetter(t: Track): string {
    return groupLetter(this.project.groups, t.groupId);
  }

  /**
   * Neue Mix/Edit-Gruppe aus den Spuren ids (wie "Create Group" in Pro Tools). Eine Spur gehört
   * höchstens einer Gruppe an und wechselt dabei aus ihrer alten heraus.
   */
  createGroup(name: string, ids: readonly string[], opts: { mix: boolean; edit: boolean } = { mix: true, edit: true }): TrackGroup | null {
    if (this.project.groups.length >= MAX_GROUPS) {
      this.setStatus(`Maximal ${MAX_GROUPS} Gruppen`);
      return null;
    }
    const g: TrackGroup = { id: uid(), name: name.slice(0, 12), on: true, mix: opts.mix, edit: opts.edit };
    this.project.groups.push(g);
    this.setMembers('groupId', g.id, ids);
    this.setStatus(`Gruppe ${groupLetter(this.project.groups, g.id)} "${g.name}" mit ${ids.length} Spuren angelegt`);
    this.changed(true);
    return g;
  }

  /** Gruppe ändern: Name, was verlinkt ist, Mitglieder. */
  updateGroup(id: string, patch: { name?: string; mix?: boolean; edit?: boolean; ids?: readonly string[] }): void {
    const g = this.group(id);
    if (!g) return;
    if (patch.name) g.name = patch.name.slice(0, 12);
    if (patch.mix !== undefined) g.mix = patch.mix;
    if (patch.edit !== undefined) g.edit = patch.edit;
    if (patch.ids) this.setMembers('groupId', id, patch.ids);
    this.changed(true);
  }

  /** Gruppe auflösen; die Spuren bleiben, wie sie sind. */
  deleteGroup(id: string): void {
    const g = this.group(id);
    if (!g) return;
    for (const t of this.project.tracks) if (t.groupId === id) t.groupId = null;
    this.project.groups = this.project.groups.filter((x) => x !== g);
    this.setStatus(`Gruppe "${g.name}" aufgelöst`);
    this.changed(true);
  }

  /** Gruppe vorübergehend ab- bzw. wieder einschalten (Spuren wirken dann einzeln). */
  toggleGroup(id: string): void {
    const g = this.group(id);
    if (!g) return;
    g.on = !g.on;
    this.setStatus(`Gruppe ${groupLetter(this.project.groups, id)} "${g.name}" ${g.on ? 'aktiv' : 'aus (Spuren einzeln)'}`);
    this.changed(true);
  }

  /** Mitglieder einer Gruppe bzw. eines Ordners auf genau ids setzen. */
  private setMembers(key: 'groupId' | 'folderId', id: string, ids: readonly string[]): void {
    const want = new Set(ids);
    for (const t of this.project.tracks) {
      // Ordner im Ordner: nicht in sich selbst und nicht zu tief
      if (key === 'folderId' && want.has(t.id) && t.folderId !== id && !canNest(this.project.tracks, t, id)) continue;
      if (want.has(t.id)) t[key] = id;
      else if (t[key] === id) t[key] = key === 'folderId' ? (this.track(id)?.folderId ?? null) : null;
    }
    if (key === 'folderId') normalizeMembership(this.project);
  }

  // ---------- Mix-Befehle mit Gruppen ----------

  /** Stand der Fader beim Anfassen, für relative Gruppenbewegungen */
  private faderBase: Map<string, number> | null = null;

  /** Fader angefasst bzw. losgelassen; gilt für die ganze Mix-Gruppe. */
  faderTouch(trackId: string, on: boolean): void {
    const t = this.track(trackId);
    if (!t) return;
    const all = [t, ...this.linked(t, 'mix')];
    this.faderBase = on ? new Map(all.map((x) => [x.id, this.liveValue(x, 'volume')])) : null;
    for (const x of all) this.autoTouch(x.id, 'volume', on);
  }

  /**
   * Fader bewegt. In einer Mix-Gruppe wandern die anderen Fader relativ mit (die Abstände bleiben).
   * Schreibt eine Spur gerade Automation, geht ihr Wert in die Fahrt. touched = Finger liegt auf dem Fader.
   */
  setFader(trackId: string, db: number, touched: boolean): void {
    const t = this.track(trackId);
    if (!t) return;
    const all = [t, ...this.linked(t, 'mix')];
    const base = this.faderBase ?? new Map(all.map((x) => [x.id, this.liveValue(x, 'volume')]));
    const lead = base.get(t.id) ?? t.volumeDb;
    let changed = false;
    for (const x of all) {
      const v = x === t ? db : relativeDb(base.get(x.id) ?? x.volumeDb, lead, db);
      if (this.autoInput(x.id, 'volume', v)) {
        // Doppeltipp (0 dB) ohne Anfassen: kurzer Eingriff, danach zurück zur Linie
        if (!touched) this.autoTouch(x.id, 'volume', false);
        continue;
      }
      x.volumeDb = v;
      changed = true;
    }
    if (changed) this.changed();
  }

  /** Mute-Taste: schaltet die Spur und ihre Mix-Gruppe (während einer Schreibfahrt als Automation). */
  toggleMute(trackId: string): void {
    const t = this.track(trackId);
    if (!t) return;
    const on = this.liveValue(t, 'mute') < 0.5;
    let changed = false;
    for (const x of [t, ...this.linked(t, 'mix')]) {
      if (this.canWrite(x)) this.autoInput(x.id, 'mute', on ? 1 : 0);
      else if (autoOn(x, 'mute')) this.autoHint(x, 'mute');
      else if (x.mute !== on) {
        x.mute = on;
        changed = true;
      }
    }
    if (changed) this.changed(true);
  }

  /** Solo-Taste: schaltet die Spur und ihre Mix-Gruppe. */
  toggleSolo(trackId: string): void {
    const t = this.track(trackId);
    if (!t) return;
    const on = !t.solo;
    for (const x of [t, ...this.linked(t, 'mix')]) x.solo = on;
    this.changed(true);
  }

  // ---------- Ordner ----------

  /**
   * Neuer Ordner mit den Spuren ids. Er steht dort, wo die erste dieser Spuren stand (sonst am
   * Ende). bus = Routing-Ordner: eigener Kanalzug im Mixer, die Spuren laufen hinein.
   */
  createFolder(name: string, bus: boolean, ids: readonly string[]): Track | null {
    if (this.project.tracks.length >= MAX_TRACKS) {
      this.setStatus(`Maximal ${MAX_TRACKS} Spuren`);
      return null;
    }
    if (this.engine.recording) {
      this.setStatus('Während der Aufnahme nicht möglich');
      return null;
    }
    const f = createFolder(name.slice(0, 12), bus);
    const idx = this.project.tracks.findIndex((t) => ids.includes(t.id));
    if (idx >= 0) {
      // Liegt die erste Spur schon in einem Ordner, kommt der neue Ordner mit hinein (Ordner im Ordner)
      const parent = this.project.tracks[idx].folderId;
      this.project.tracks.splice(idx, 0, f);
      if (parent && canNest(this.project.tracks, f, parent)) f.folderId = parent;
    } else this.project.tracks.push(f);
    this.setMembers('folderId', f.id, ids);
    this.ui.selectedTrackId = f.id;
    this.setStatus(`${bus ? 'Routing-Ordner' : 'Ordner'} "${f.name}" mit ${folderMembers(this.project, f.id).length} Spuren angelegt`);
    this.changed(true);
    return f;
  }

  /** Ordner ändern: Name, Routing (Bus) und Spuren darin. */
  updateFolder(id: string, patch: { name?: string; bus?: boolean; ids?: readonly string[] }): void {
    const f = this.track(id);
    if (!f || f.kind !== 'folder') return;
    if (this.engine.recording && patch.bus !== undefined && patch.bus !== f.bus) return this.setStatus('Während der Aufnahme nicht möglich');
    if (patch.name) f.name = patch.name.slice(0, 12);
    if (patch.bus !== undefined) {
      f.bus = patch.bus;
      f.stereo = patch.bus;
    }
    if (patch.ids) this.setMembers('folderId', id, patch.ids);
    this.changed(true);
  }

  /** Ordner auf- bzw. zuklappen. Die Spuren darin spielen weiter (kein Undo-Schritt). */
  toggleFolder(id: string): void {
    const f = this.track(id);
    if (!f || f.kind !== 'folder') return;
    f.collapsed = !f.collapsed;
    const sel = this.track(this.ui.selectedTrackId);
    const tracks = this.project.tracks;
    if (f.collapsed && sel && insideFolder(tracks, sel, id)) this.ui.selectedTrackId = id;
    const clip = this.findClip(this.ui.selectedClipId);
    if (f.collapsed && clip && insideFolder(tracks, clip.track, id)) this.ui.selectedClipId = null;
    this.changed(true);
  }

  /** Spur (oder Ordner) in einen Ordner legen bzw. herausnehmen (folderId null). */
  moveToFolder(trackId: string, folderId: string | null): void {
    const t = this.track(trackId);
    if (!t || t.folderId === folderId) return;
    if (!canNest(this.project.tracks, t, folderId)) return this.setStatus(`Ordner gehen höchstens ${MAX_NEST} Ebenen tief`);
    t.folderId = folderId;
    // Herausgenommen steht die Spur danach direkt unter dem Ordner (orderFolders)
    normalizeMembership(this.project);
    this.changed(true);
  }

  /**
   * Spur per Ziehen umsortieren, auch in einen Ordner hinein oder heraus. Ein Ordner nimmt seinen
   * Inhalt mit. Liefert false, wenn das Ziel nicht geht (Ordner in sich selbst, zu tief).
   */
  moveTrack(id: string, drop: TrackDrop): boolean {
    if (this.engine.recording) {
      this.setStatus('Während der Aufnahme nicht möglich');
      return false;
    }
    const t = this.track(id);
    if (!t) return false;
    const problem = dropProblem(this.project.tracks, id, drop);
    if (problem) {
      this.setStatus(problem === 'self' ? 'Ein Ordner kann nicht in sich selbst liegen' : `Ordner gehen höchstens ${MAX_NEST} Ebenen tief`);
      return false;
    }
    const next = moveTrack(this.project.tracks, id, drop);
    if (!next) return false;
    this.project.tracks = next;
    const parent = this.track(t.folderId);
    this.setStatus(parent ? `${t.name} → Ordner ${parent.name}` : `${t.name} verschoben`);
    this.changed(true);
    return true;
  }

  /** Spurfarbe setzen. Bei einem Ordner auf Wunsch auch für alles darin. */
  setTrackColor(id: string, color: string, withContents = false): void {
    const t = this.track(id);
    if (!t) return;
    t.color = color;
    if (withContents && t.kind === 'folder') for (const m of folderContents(this.project, id)) m.color = color;
    this.changed(true);
  }

  // ---------- Clips ----------

  findClip(id: string | null): { track: Track; clip: Clip } | null {
    for (const track of this.project.tracks) {
      const clip = track.clips.find((c) => c.id === id);
      if (clip) return { track, clip };
    }
    return null;
  }

  /** Clips, die über die Edit-Gruppe mit dem Clip mitgehen: gleicher Zeitbereich auf den anderen Spuren */
  linkedClips(clipId: string | null): { track: Track; clip: Clip }[] {
    const found = this.findClip(clipId);
    if (!found) return [];
    const { clip } = found;
    return this.linked(found.track, 'edit').flatMap((track) =>
      clipsInRange(track.clips, clip.start, clip.start + clip.duration).map((c) => ({ track, clip: c })),
    );
  }

  /** Was beim Anfassen eines Clips mitgeht (für moveClip/commitMove) */
  clipLink(clipId: string): ClipLink | undefined {
    const found = this.findClip(clipId);
    if (!found) return undefined;
    const clips = this.linkedClips(clipId).map(({ clip }) => ({ clip, from: clip.start }));
    return clips.length ? { from: found.clip.start, clips } : undefined;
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
    // Edit-Gruppe: die Clips im selben Bereich auf den anderen Spuren werden im selben Abstand kopiert
    let res!: ReturnType<typeof duplicateClip>;
    for (const it of [found, ...this.linkedClips(clip.id)]) {
      const r = duplicateClip(it.track.clips, it.clip, n, step);
      it.track.clips = r.clips;
      if (it.clip === clip) res = r;
      // Automation unter dem Clip wandert mit (wie Duplicate in Pro Tools), alle Linien der Spur
      for (const param of AUTO_PARAMS) {
        const piece = extractRange(it.track.auto[param], it.clip.start, it.clip.start + it.clip.duration, param);
        for (const copy of r.copies) it.track.auto[param] = pasteRange(it.track.auto[param], piece, copy.start, param);
      }
    }
    void track;
    this.ui.selectedClipId = res.copies[res.copies.length - 1].id;
    this.setStatus(n === 1 ? 'Clip dupliziert' : `Clip ${n}× wiederholt`);
    this.changed(true);
  }

  /** Überschreibt einen Bereich auf einer Spur (wie beim Aufnehmen/Verschieben in Pro Tools). */
  replaceRange(track: Track, from: number, to: number, except?: string): void {
    track.clips = replaceRange(track.clips, from, to, except);
  }

  /**
   * Clip verschieben. link = Clips der Edit-Gruppe samt ihrer Lage beim Anfassen (siehe
   * clipLink): Sie wandern um denselben Betrag mit; die Spur wechselt dann keiner der Clips.
   */
  moveClip(clipId: string, start: number, trackId: string, link?: ClipLink): void {
    const found = this.findClip(clipId);
    if (!found) return;
    const { track, clip } = found;
    if (link?.clips.length) {
      // Verschiebung gegenüber dem Anfassen; kein Clip darf vor 0 rutschen
      const d = Math.max(start - link.from, -link.from, ...link.clips.map((l) => -l.from));
      clip.start = link.from + d;
      for (const l of link.clips) l.clip.start = l.from + d;
      this.ui.selectedTrackId = track.id;
      return;
    }
    clip.start = Math.max(0, start);
    // Auf einen Ordner lässt sich kein Clip legen
    const target = this.track(trackId);
    if (target && target !== track && target.kind !== 'folder') {
      track.clips = track.clips.filter((c) => c !== clip);
      target.clips.push(clip);
      this.ui.selectedTrackId = target.id;
    } else this.ui.selectedTrackId = track.id;
  }

  /**
   * Abgebrochener Clip-Drag (z. B. ein zweiter Finger kommt dazu und es wird gezoomt): Clip samt
   * Edit-Gruppe dorthin zurück, wo er beim Anfassen lag, auch an dieselbe Stelle der Clip-Liste.
   * moveClip verändert das Modell schon während des Ziehens; ohne dieses Zurücksetzen bliebe der
   * Clip auf der fremden Spur über einem anderen Clip liegen, ohne Undo-Schritt.
   */
  cancelMove(clipId: string, origin: { trackId: string; index: number; start: number }, link?: ClipLink): void {
    const found = this.findClip(clipId);
    if (!found) return;
    const { track, clip } = found;
    clip.start = origin.start;
    for (const l of link?.clips ?? []) l.clip.start = l.from;
    const home = this.track(origin.trackId);
    if (home && home !== track) {
      track.clips = track.clips.filter((c) => c !== clip);
      home.clips.splice(Math.min(origin.index, home.clips.length), 0, clip);
    }
    this.ui.selectedTrackId = home?.id ?? track.id;
    this.emit(true);
  }

  /** Nach dem Loslassen: andere Clips überschreiben, die vom verschobenen Clip verdeckt werden. */
  commitMove(clipId: string, link?: ClipLink): void {
    const found = this.findClip(clipId);
    if (!found) return;
    this.replaceRange(found.track, found.clip.start, found.clip.start + found.clip.duration, clipId);
    for (const l of link?.clips ?? []) {
      const t = this.findClip(l.clip.id)?.track;
      if (t) this.replaceRange(t, l.clip.start, l.clip.start + l.clip.duration, l.clip.id);
    }
    this.changed(true);
  }

  /** Clip am Edit-Cursor trennen ("Separate" in Pro Tools). */
  splitAtCursor(): void {
    const t = this.ui.cursor;
    const lead = this.ui.selectedClipId ? this.findClip(this.ui.selectedClipId)?.track : this.track(this.ui.selectedTrackId);
    // Edit-Gruppe: auf allen Spuren der Gruppe an derselben Stelle trennen
    const tracks = lead ? [lead, ...this.linked(lead, 'edit')] : [];
    let did = false;
    for (const track of tracks) {
      const clip = clipAt(track.clips, t);
      if (!clip) continue;
      const [left, right] = splitClip(clip, t);
      track.clips[track.clips.indexOf(clip)] = left;
      track.clips.push(right);
      if (track === lead) this.ui.selectedClipId = right.id;
      did = true;
    }
    if (did) this.changed(true);
    else this.setStatus('Kein Clip unter dem Cursor auf der gewählten Spur');
  }

  deleteSelectedClip(): void {
    const found = this.findClip(this.ui.selectedClipId);
    if (!found) return;
    // Edit-Gruppe: die Clips im selben Bereich auf den anderen Spuren gehen mit
    for (const { track, clip } of [found, ...this.linkedClips(found.clip.id)]) track.clips = track.clips.filter((c) => c !== clip);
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

  /**
   * Audiodateien als Clips importieren. Ohne at: ab dem Edit-Cursor auf die gewählte Spur (bzw. die
   * nächsten). at (Ziehen aus dem Dateibrowser): an diese Stelle; trackId null = neue Spur am Ende.
   */
  async importFiles(files: FileList | File[], at?: { trackId: string | null; start: number }): Promise<void> {
    if (this.engine.recording) return this.setStatus('Während der Aufnahme nicht möglich');
    await this.engine.resume();
    // Ein Import ist ein Undo-Schritt, auch wenn er mehrere Dateien und neue Spuren umfasst
    this.holdHistory();
    const sel = this.track(this.ui.selectedTrackId);
    const audio = (t: Track) => !t.hidden && t.kind !== 'folder' && !isInstrument(t);
    const tracks = this.project.tracks;
    // Ordner gewählt: auf seine erste Spur (bzw. die nächste normale Spur) importieren
    let track: Track | undefined | null = at
      ? at.trackId
        ? this.track(at.trackId)
        : null
      : sel && audio(sel)
        ? sel
        : ((sel ? tracks.slice(tracks.indexOf(sel) + 1).find(audio) : undefined) ?? tracks.find(audio));
    if (track && !audio(track)) track = null;
    const gen = this.sessionGen;
    for (const file of Array.from(files)) {
      // Während des Dekodierens kann eine andere Session geöffnet worden sein: dort nichts ablegen
      if (gen !== this.sessionGen) break;
      if (!track) {
        track = this.addTrack();
        if (!track) break;
      }
      try {
        this.setStatus(`Importiere ${file.name}…`, true);
        const buf = await this.engine.ctx.decodeAudioData(await file.arrayBuffer());
        if (gen !== this.sessionGen) break;
        // Undo/Redo während des Dekodierens ersetzt das Projekt: die Spur im aktuellen Stand suchen
        track = this.track(track.id) ?? this.addTrack();
        if (!track) break;
        // Stereo-Datei: beide Kanäle behalten. Eine leere Mono-Spur wird zur Stereo-Spur, sonst
        // kommt die Datei auf eine neue Stereo-Spur direkt dahinter (wie Pro Tools beim Import).
        if (buf.numberOfChannels >= 2 && !track.stereo) {
          if (!track.clips.length) track.stereo = true;
          else {
            const st = this.addTrack(true, track);
            if (!st) break;
            track = st;
          }
        }
        // Clip sofort in die Session, dann speichern: so schützt die Session die Aufnahme vor pruneAudio
        const id = uid();
        this.engine.buffers.set(id, buf);
        const start = at?.start ?? this.ui.cursor;
        this.replaceRange(track, start, start + buf.duration);
        const clip: Clip = { id: uid(), bufferId: id, name: file.name.replace(/\.[^.]+$/, ''), start, offset: 0, duration: buf.duration };
        track.clips.push(clip);
        this.ui.selectedClipId = clip.id;
        if (await this.persistAudio(id, buf)) this.setStatus(`Importiert: ${file.name}`);
        // Loop mit Tempo im Namen ("… 120 BPM"): gleich ans Session-Tempo anpassen (wie Auto-Warp)
        const bpm = bpmFromName(clip.name);
        if (bpm && buf.duration <= AUTO_WARP_MAX && warpFactorOk(bpm, this.project.bpm)) {
          await this.setClipWarp(clip.id, { bpm, mode: guessMode(clip.name) });
        }
      } catch (e) {
        console.error(e);
        this.setStatus(`${file.name} konnte nicht gelesen werden`);
      }
      // Bei mehreren Dateien auf die jeweils nächste Spur legen
      const idx = this.project.tracks.indexOf(track!);
      track = this.project.tracks.slice(idx + 1).find(audio);
    }
    void this.ensurePersistent();
    this.changed(true);
    this.releaseHistory();
  }

  /** Audiodatei als Sample in den Sampler einer Instrument-Spur laden (Ziehen aus dem Dateibrowser) */
  async loadSampleFile(trackId: string, file: File): Promise<void> {
    if (this.engine.recording) return this.setStatus('Während der Aufnahme nicht möglich');
    const gen = this.sessionGen;
    let buf: AudioBuffer;
    try {
      this.setStatus(`Lade ${file.name}…`, true);
      buf = await this.engine.ctx.decodeAudioData(await file.arrayBuffer());
    } catch (e) {
      console.error(e);
      return this.setStatus(`${file.name} konnte nicht gelesen werden`);
    }
    const t = this.track(trackId);
    if (gen !== this.sessionGen || !t?.instrument) return;
    const id = uid();
    await this.storeAudio(id, buf);
    const i = t.instrument;
    const old = i.sampler;
    i.sampler = {
      bufferId: id,
      offset: 0,
      duration: Math.min(buf.duration, 20),
      name: file.name.replace(/\.[^.]+$/, ''),
      root: old?.root ?? 60,
      attack: old?.attack ?? 0.002,
      release: old?.release ?? 0.15,
      oneShot: old?.oneShot ?? false,
      level: old?.level ?? 0,
    };
    i.kind = 'sampler';
    this.pendingAudio.delete(id);
    this.changed(true);
    this.setStatus(`Sampler auf ${t.name}: ${i.sampler.name}`);
  }

  // ---------- Warp (Tempo folgen ohne Tonhöhenänderung) ----------

  /** Läuft gerade ein Warp-Vorgang (Rechnen im Worker)? Dann keine zweite Tempoänderung. */
  warping = false;

  /** Fertig gerechnete Fassungen, die noch an keinem Clip hängen (z. B. nach Undo) */
  private warpRenders: { w: ClipWarp; id: string }[] = [];

  /**
   * Buffer des Originals w.src, gedehnt auf das Tempo at. Schon gerechnete Fassungen (an einem
   * Clip der Session oder aus diesem Lauf) werden wiederverwendet. Neue Fassungen landen wie
   * Aufnahmen in IndexedDB und sind bis pendingAudio.delete(id) vor dem Aufräumen geschützt.
   */
  private async warpBuffer(w: Omit<ClipWarp, 'at'>, at: number): Promise<string> {
    const want = { ...w, at };
    if (Math.abs(w.bpm - at) < 1e-9) return w.src;
    const has = (id: string) => this.engine.buffers.has(id);
    for (const t of this.project.tracks) for (const c of t.clips) if (c.warp && sameRender(c.warp, want) && has(c.bufferId)) return c.bufferId;
    const hit = this.warpRenders.find((r) => sameRender(r.w, want) && has(r.id));
    if (hit) {
      this.pendingAudio.add(hit.id);
      return hit.id;
    }
    const src = this.engine.buffers.get(w.src);
    if (!src) throw new Error('Original fehlt');
    const buf = await stretchBuffer(src, warpFactor(w.bpm, at), w.mode);
    const id = uid();
    await this.storeAudio(id, buf);
    this.warpRenders.push({ w: want, id });
    if (this.warpRenders.length > 32) this.warpRenders.shift();
    return id;
  }

  /**
   * Schaltet Warp für einen Clip ein (oder ändert Original-Tempo/Modus) bzw. mit null aus.
   * Der Clip behält seine Startposition; Länge, Offset und Fades wachsen mit dem Material.
   */
  async setClipWarp(clipId: string, next: { bpm: number; mode: WarpMode } | null): Promise<boolean> {
    if (this.engine.recording) {
      this.setStatus('Während der Aufnahme nicht möglich');
      return false;
    }
    if (this.warping) {
      this.setStatus('Warp läuft noch…');
      return false;
    }
    const found = this.findClip(clipId);
    if (!found) return false;
    const before = found.clip.warp;
    const at = this.project.bpm;
    if (next && !warpFactorOk(next.bpm, at)) {
      this.setStatus('Tempo zu weit vom Session-Tempo entfernt (höchstens Faktor 4)');
      return false;
    }
    const srcId = before?.src ?? found.clip.bufferId;
    const gen = this.sessionGen;
    let id = srcId;
    this.warping = true;
    try {
      if (next) {
        this.setStatus('Warp: rechne…', true);
        this.emit(false);
        id = await this.warpBuffer({ src: srcId, bpm: next.bpm, mode: next.mode }, at);
      }
    } catch (e) {
      console.error(e);
      this.setStatus('Warp fehlgeschlagen');
      return false;
    } finally {
      this.warping = false;
    }
    // Während des Rechnens kann Undo, eine andere Session oder ein Tempowechsel dazwischen gekommen sein
    const clip = this.findClip(clipId)?.clip;
    if (gen !== this.sessionGen || !clip || JSON.stringify(clip.warp) !== JSON.stringify(before) || this.project.bpm !== at) {
      this.pendingAudio.delete(id);
      this.setStatus('Warp abgebrochen');
      return false;
    }
    const buf = this.engine.buffers.get(id);
    // Zurück auf Originallänge, dann auf die neue Dehnung
    const k = (before ? 1 / warpFactor(before.bpm, before.at) : 1) * (next ? warpFactor(next.bpm, at) : 1);
    clip.bufferId = id;
    if (buf) scaleClipTimes(clip, k, buf.duration);
    if (next) clip.warp = { src: srcId, bpm: next.bpm, mode: next.mode, at };
    else delete clip.warp;
    this.changed(true);
    this.pendingAudio.delete(id);
    this.setStatus(next ? `Warp: ${fmtBpm(next.bpm)} → ${fmtBpm(at)} BPM` : 'Warp aus');
    return true;
  }

  /**
   * Neues Session-Tempo. Gewarpte Clips werden neu gedehnt und bleiben auf ihrem Takt (Start
   * wandert mit), Aufnahmen ohne Warp bleiben in Sekunden, wo sie sind. Ein Undo-Schritt.
   */
  async setBpm(bpm: number): Promise<boolean> {
    const old = this.project.bpm;
    if (!(bpm >= 30 && bpm <= 300) || bpm === old) return false;
    if (this.warping) {
      this.setStatus('Warp läuft noch…');
      return false;
    }
    const warped = this.project.tracks.flatMap((t) => t.clips.filter((c) => c.warp));
    if (!warped.length) {
      this.rescaleMidi(old, bpm);
      this.project.bpm = bpm;
      this.changed(true);
      return true;
    }
    if (this.engine.recording) {
      this.setStatus('Während der Aufnahme nicht möglich');
      return false;
    }
    const tooFar = warped.filter((c) => !warpFactorOk(c.warp!.bpm, bpm)).length;
    const gen = this.sessionGen;
    const snapshot = JSON.stringify(this.project);
    const ids = new Map<string, string>();
    this.warping = true;
    try {
      let n = 0;
      for (const c of warped) {
        const w = c.warp!;
        if (!warpFactorOk(w.bpm, bpm)) continue;
        this.setStatus(`Tempo ${fmtBpm(bpm)}: Warp ${++n}/${warped.length - tooFar}…`, true);
        ids.set(c.id, await this.warpBuffer(w, bpm));
        if (gen !== this.sessionGen) break;
      }
    } catch (e) {
      console.error(e);
      for (const id of ids.values()) this.pendingAudio.delete(id);
      this.setStatus('Tempowechsel fehlgeschlagen');
      return false;
    } finally {
      this.warping = false;
    }
    if (gen !== this.sessionGen || JSON.stringify(this.project) !== snapshot) {
      // Inzwischen bearbeitet (Undo, Schnitt, andere Session): lieber nichts halb anwenden
      for (const id of ids.values()) this.pendingAudio.delete(id);
      this.setStatus('Tempowechsel abgebrochen, bitte noch einmal');
      return false;
    }
    this.rescaleMidi(old, bpm);
    this.project.bpm = bpm;
    for (const t of this.project.tracks) {
      for (const c of t.clips) {
        const id = c.warp && ids.get(c.id);
        if (!c.warp || !id) continue;
        const k = c.warp.at / bpm;
        const buf = this.engine.buffers.get(id);
        c.bufferId = id;
        if (buf) scaleClipTimes(c, k, buf.duration, true);
        c.warp = { ...c.warp, at: bpm };
      }
    }
    this.changed(true);
    for (const id of ids.values()) this.pendingAudio.delete(id);
    this.setStatus(tooFar ? `Tempo ${fmtBpm(bpm)}: ${tooFar} Clip(s) zu weit weg, nicht angepasst` : `Tempo ${fmtBpm(bpm)} BPM`);
    return true;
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

  /** Exportformat für Bounce to Disk; gilt für alle Sessions (localStorage), nicht rückgängig zu machen */
  get wavBits(): WavBits {
    const v = Number(localStorage.getItem('fastdaw.wavBits'));
    return v === 24 || v === 32 ? v : 16;
  }

  set wavBits(bits: WavBits) {
    localStorage.setItem('fastdaw.wavBits', String(bits));
  }

  async exportWav(): Promise<void> {
    if (!this.project.tracks.some((t) => t.clips.length)) {
      this.setStatus('Nichts zu exportieren');
      return;
    }
    this.setStatus('Bounce to Disk…', true);
    let mix: AudioBuffer;
    try {
      await this.midi.idle();
      mix = await this.engine.renderMix(this.project, (f) => this.setStatus(`Bounce to Disk… ${Math.round(f * 100)} %`, true));
    } catch (e) {
      console.error(e);
      this.setStatus('Export fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e)));
      return;
    }
    const name = safeName(this.project.name || 'mix');
    const bits = this.wavBits;
    download(encodeWav(mix, { bits }), `${name}.wav`);
    this.setStatus(`Exportiert: ${name}.wav (${bits === 32 ? '32 Bit Float' : `${bits} Bit`})`);
  }

  // ---------- Sessions (Projektverwaltung) ----------

  /** Zählt Session-Wechsel hoch, damit ein noch laufendes loadAudio() der alten Session abbricht. */
  private sessionGen = 0;

  async listSessions(): Promise<SessionInfo[]> {
    await this.save();
    return db.listSessions();
  }

  private async takenNames(except?: string): Promise<string[]> {
    return (await db.listSessions()).filter((s) => s.id !== except).map((s) => s.name);
  }

  /** Vor jedem Wechsel: Transport anhalten und den aktuellen Stand sicher speichern. */
  private async leaveSession(): Promise<boolean> {
    if (this.engine.recording) {
      this.setStatus('Während der Aufnahme nicht möglich');
      return false;
    }
    if (this.engine.playing) await this.stop();
    this.commitHistory();
    await this.save();
    return true;
  }

  /**
   * Macht p zur offenen Session. buffers: Aufnahmen, die schon im Speicher sind (Rest wird aus
   * IndexedDB nachgeladen). persist: Session ist neu und muss erst gespeichert werden.
   */
  private async enterSession(p: Project, persist: boolean, buffers?: Map<string, AudioBuffer>): Promise<void> {
    this.sessionGen++;
    this.loading = false;
    this.project = p;
    // Aufnahmen, die auch die neue Session benutzt (Duplikat), nicht neu laden
    const ids = referencedIds(p);
    for (const id of [...this.engine.buffers.keys()]) if (!ids.has(id)) this.engine.buffers.delete(id);
    for (const [id, b] of buffers ?? []) this.engine.buffers.set(id, b);
    dropPeaks(new Set(this.engine.buffers.keys()));
    this.ui.cursor = 0;
    this.ui.selectedClipId = null;
    this.ui.selectedTrackId = visibleTracks(p)[0]?.id ?? null;
    this.ui.autoView = {};
    this.history.reset(p);
    this.historyDirty = false;
    if (persist) await this.save();
    else {
      this.lastSaved = JSON.stringify(p);
      await db.setLastProject(p.id);
    }
    this.status = '';
    this.engine.sync(p);
    this.midi.sync(p);
    this.emit(true);
    void this.loadAudio();
    // Aufnahmen, die nur noch Undo-Stände der alten Session brauchten, freigeben
    void db.pruneAudio(this.audioInUse()).catch(() => {});
  }

  async openSession(id: string): Promise<void> {
    if (id === this.project.id) return;
    if (!(await this.leaveSession())) return;
    const stored = await db.loadProject(id);
    if (!stored) return this.setStatus('Session nicht gefunden');
    this.legacyStereo = legacyStereoIds(stored);
    await this.enterSession(normalizeProject(stored), false);
    this.setStatus(`Session geöffnet: ${this.project.name}`);
  }

  /** Legt eine leere Session an und öffnet sie. Die bisherige bleibt gespeichert. */
  async newSession(name = 'Neue Session'): Promise<void> {
    if (!(await this.leaveSession())) return;
    const p = createProject();
    p.name = uniqueName(name, await this.takenNames());
    await this.enterSession(p, true);
    this.setStatus(`Neue Session: ${p.name}`);
  }

  /** Speichern unter: Kopie der offenen Session anlegen und mit ihr weiterarbeiten (Aufnahmen werden geteilt). */
  async saveSessionAs(name: string): Promise<void> {
    if (!(await this.leaveSession())) return;
    const copy: Project = normalizeProject(JSON.parse(JSON.stringify(this.project)));
    copy.id = uid();
    copy.name = uniqueName(name, await this.takenNames());
    await this.enterSession(copy, true);
    this.setStatus(`Gespeichert unter: ${copy.name}`);
  }

  /** Kopie einer Session anlegen, ohne sie zu öffnen. Gibt die neue Id zurück. */
  async duplicateSession(id: string, name?: string): Promise<string | null> {
    if (id === this.project.id) await this.save();
    const src = await db.loadProject(id);
    if (!src) return null;
    const copy: Project = { ...src, id: uid() };
    copy.name = uniqueName(name ?? copyName(src.name, []), await this.takenNames());
    await db.saveProject(copy, { makeLast: false });
    return copy.id;
  }

  async renameSession(id: string, name: string): Promise<void> {
    const clean = name.trim().slice(0, 40);
    if (!clean) return;
    if (id === this.project.id) {
      this.project.name = clean;
      this.changed();
      await this.save();
    } else await db.renameProject(id, clean);
  }

  /**
   * Löscht eine Session samt Aufnahmen, die keine andere Session benutzt. Ist es die offene,
   * geht es mit der zuletzt gespeicherten weiter (oder einer neuen, leeren).
   */
  async deleteSession(id: string): Promise<void> {
    if (id === this.project.id) {
      if (this.engine.recording) return this.setStatus('Während der Aufnahme nicht möglich');
      if (this.engine.playing) await this.stop();
      // Ein noch anstehendes Speichern legte die gelöschte Session sonst wieder an
      if (this.saveTimer !== null) clearTimeout(this.saveTimer);
      this.saveTimer = null;
      const next = mostRecent(await db.listSessions(), id);
      const stored = next && (await db.loadProject(next.id));
      await db.deleteProject(id);
      if (stored) {
        this.legacyStereo = legacyStereoIds(stored);
        await this.enterSession(normalizeProject(stored), false);
      }
      else await this.enterSession(createProject(), true);
    } else {
      await db.deleteProject(id);
      await db.pruneAudio(this.audioInUse());
    }
  }

  /** Legt aus einem Backup eine neue Session an und öffnet sie. Wirft bei ungültiger Datei. */
  async importBackup(file: File): Promise<void> {
    if (!(await this.leaveSession())) return;
    this.setStatus(`Lese ${file.name}…`, true);
    const { project, audio } = await decodeBackup(file);
    const buffers = new Map<string, AudioBuffer>();
    const rate = this.engine.ctx.sampleRate;
    for (const a of audio) buffers.set(a.id, await resampleBuffer(db.toAudioBuffer(a), rate));
    // Erst die Aufnahmen schreiben, dann die Session, die auf sie verweist
    for (const a of audio) await db.saveAudioData(a);
    this.legacyStereo = legacyStereoIds(project);
    const restored: Project = normalizeProject(project);
    // Dieselbe Session existiert noch (Backup vom eigenen Gerät): als eigene Kopie anlegen
    if (await db.hasProject(restored.id)) restored.id = uid();
    restored.name = uniqueName(restored.name, await this.takenNames());
    void this.ensurePersistent();
    await this.enterSession(restored, true, buffers);
    this.setStatus(`Backup geladen als Session „${restored.name}“`);
  }
}

function safeName(s: string): string {
  return s.replace(/[^\w\- äöüÄÖÜß]/g, '_');
}

/** Auto-Warp beim Import nur für Loops und kurze Samples, nicht für ganze Songs */
const AUTO_WARP_MAX = 60;
