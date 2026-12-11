// Datenmodell der Session. Alles hier ist reines JSON und landet so in IndexedDB.
// Die Audiodaten selbst liegen getrennt (siehe storage/db.ts), Clips verweisen nur per bufferId.
import { type TrackAuto, VOL_MAX, VOL_MIN, createAuto, normalizeAuto } from './automation';
import { type AuxReturn, type Send, createReturns, createSends, normalizeReturns, normalizeSends } from './auxsend';
import { type ChannelComp, createComp, normalizeComp } from './comp';
import { type ChannelEq, createEq, normalizeEq } from './eq';
import { type FadeShape, normalizeClipFades } from './fades';
import { type ClipWarp, normalizeWarp } from './warp';
import { type FxUnit, normalizeRack } from './fx/registry';
import { DEFAULT_GRID, type GridValue, normalizeGridValue } from './grid';
import { type MasterBus, createMaster, normalizeMaster } from './master';
import { type TrackGroup, normalizeGroups } from './groups';
import { ancestors, folderOf, insideFolder, monitorAudible } from './monitor';
export { type MonitorSource, ancestors, folderOf, insideFolder, monitorAudible, soloActive, soloed } from './monitor';
import { type Marker, type Range, type Section, normalizeLoop, normalizeMarkers, normalizeSections } from './timeline';
import { type Take, normalizeTakes } from './takes';
import { type MidiData, normalizeMidi } from './midi/notes';
import { type Instrument, normalizeInstrument } from './midi/instrument';

export interface Clip {
  id: string;
  bufferId: string;
  name: string;
  /** Position auf der Timeline in Sekunden */
  start: number;
  /** Startpunkt innerhalb des Audiobuffers in Sekunden */
  offset: number;
  /** Länge in Sekunden */
  duration: number;
  /** Fade-In-Länge in Sekunden (fehlt = kein Fade) */
  fadeIn?: number;
  /** Fade-Out-Länge in Sekunden */
  fadeOut?: number;
  fadeInShape?: FadeShape;
  fadeOutShape?: FadeShape;
  /** Clip-Gain in dB vor dem Kanalzug (fehlt = 0 dB) */
  gainDb?: number;
  /** Warp: folgt dem Session-Tempo ohne Tonhöhenänderung (siehe warp.ts). Fehlt = nicht gewarpt */
  warp?: ClipWarp;
  /**
   * MIDI-Clip: Noten statt Aufnahme. Das Instrument der Spur rechnet sie zu Audio, das unter
   * bufferId = midiBufferId(id) nur im Arbeitsspeicher liegt (nie in IndexedDB, siehe midi/renderer.ts).
   * offset/duration wirken wie bei Audio-Clips auf das gerechnete Pattern ab Tick 0.
   */
  midi?: MidiData;
}

/** Puffer-id der gerechneten Noten eines MIDI-Clips */
export function midiBufferId(clipId: string): string {
  return `midi:${clipId}`;
}

/** Alle Aufnahmen, die ein Clip braucht: der gespielte Buffer und bei Warp das Original */
export function clipBuffers(c: Pick<Clip, 'bufferId' | 'warp' | 'midi'>): string[] {
  // Gerechnete Noten sind keine Aufnahme: entstehen beim Laden neu
  if (c.midi) return [];
  return c.warp && c.warp.src !== c.bufferId ? [c.bufferId, c.warp.src] : [c.bufferId];
}

/** 'audio' = normale Spur mit Clips; 'folder' = Ordner-Spur (siehe folders.ts) */
export type TrackKind = 'audio' | 'folder';

export interface Track {
  id: string;
  /** Normale Spur oder Ordner. Ein Ordner hat keine Clips; als Bus hat er einen eigenen Kanalzug. */
  kind: TrackKind;
  name: string;
  color: string;
  /** Fader in dB (-Infinity = ganz unten) */
  volumeDb: number;
  /** -1 (links) … +1 (rechts). Mono-Spur: Panorama, Stereo-Spur: Balance */
  pan: number;
  /**
   * Stereo-Spur: Clips und Aufnahmen behalten beide Kanäle, Pan wirkt als Balance.
   * Mono-Spur: Stereo-Clips werden zu Mono zusammengemischt, Pan setzt das Signal ins Panorama.
   */
  stereo: boolean;
  /**
   * Ausgeblendet und inaktiv (wie "Hide and Make Inactive" in Pro Tools): kein Kanalzug, rechnet
   * nicht, spielt nicht. So bleibt das Original nach Bounce in Place erhalten, ohne CPU zu kosten.
   */
  hidden: boolean;
  mute: boolean;
  solo: boolean;
  armed: boolean;
  /** Kanal-EQ (liegt vor dem Fader, wie an der Konsole) */
  eq: ChannelEq;
  /** Kanal-Kompressor (standardmäßig hinter dem EQ, per PRE EQ davor) */
  comp: ChannelComp;
  /** FX-Rack: Insert-Effekte hinter EQ und Kompressor, vor dem Fader. Reihenfolge = Signalweg. */
  fx: FxUnit[];
  /** AUX-Sends A und B (Pegel, PRE/POST Fader) */
  sends: Send[];
  /** Automation von Lautstärke, Pan, Mute und den Sends A/B samt Modus (READ, TOUCH, …) */
  auto: TrackAuto;
  clips: Clip[];
  /**
   * Takes der Loop-Aufnahme (Take-Spuren unter der Spur). Die Clips oben sind der Comp, der aus
   * ihnen zusammengesetzt wird. Ordner haben keine.
   */
  takes: Take[];
  /** Ordner, in dem die Spur liegt. Auch Ordner können in Ordnern liegen (bis MAX_NEST Ebenen). */
  folderId: string | null;
  /** Mix/Edit-Gruppe (project.groups), höchstens eine je Spur */
  groupId: string | null;
  /** Nur Ordner: eingeklappt (Mitglieder sind in Edit und Mix verborgen, rechnen aber weiter) */
  collapsed: boolean;
  /** Nur Ordner: Routing-Ordner mit eigenem Kanalzug (Subgruppe), die Mitglieder laufen dort hinein */
  bus: boolean;
  /** Instrument-Spur: Synth oder Sampler spielt die Noten ihrer MIDI-Clips. Fehlt = Audiospur */
  instrument?: Instrument;
}

export interface Project {
  id: string;
  name: string;
  bpm: number;
  beatsPerBar: number;
  /** Rasterwert für den Grid-Modus (Notenwert, z. B. 1/16) */
  gridValue: GridValue;
  masterDb: number;
  /** Master-Sektion: Bus-Kompressor, FX-Rack, Stereobreite, Limiter */
  master: MasterBus;
  /** AUX-Returns A und B: Hall und Echo, münden vor dem Bus-Kompressor in die Summe */
  returns: AuxReturn[];
  tracks: Track[];
  /** Mix/Edit-Gruppen (wie die Gruppenliste in Pro Tools) */
  groups: TrackGroup[];
  /** Manueller Latenzausgleich in ms. null = automatisch schätzen */
  latencyMs: number | null;
  metronome: boolean;
  countIn: boolean;
  /** Loop-Bereich (Timeline-Auswahl im Lineal), null = keiner */
  loop: Range | null;
  /** Loop Playback: Wiedergabe wiederholt den Loop-Bereich */
  loopOn: boolean;
  /** Punch-In: Aufnahme nur innerhalb des Loop-Bereichs, mit einem Takt Vorlauf */
  punch: boolean;
  /** Memory Locations: benannte Positionen */
  markers: Marker[];
  /** Benannte, farbige Songabschnitte */
  sections: Section[];
  /**
   * Pan-Law der Mono-Spuren. 3 = Constant Power, Mitte -3 dB (seit Dezember 2026). Fehlt der Wert,
   * stammt die Session aus der Zeit davor (Mitte 0 dB): normalizeProject gleicht dann einmalig aus.
   */
  panLaw?: 3;
}

/**
 * Ab dieser Spuranzahl weist die App darauf hin, dass es auf schwächeren Handys eng werden kann
 * (gemessen mit scripts/bench-tracks.mjs, siehe README). Kein festes Limit: wie viele Spuren
 * gehen, hängt vom Gerät ab.
 */
export const TRACK_WARN = 16;

/** Technische Obergrenze, nur gegen versehentliches Dauertippen. */
export const MAX_TRACKS = 64;

/** Nächster freier Standardname "Audio n" (wie in Pro Tools, Lücken werden nicht aufgefüllt). */
export function nextTrackIndex(tracks: readonly Pick<Track, 'name'>[]): number {
  const used = new Set(tracks.map((t) => t.name));
  let i = tracks.length;
  while (used.has(`Audio ${i + 1}`)) i++;
  return i;
}

// Farben wie die Farbstreifen über den Kanalzügen
export const TRACK_COLORS = [
  '#d9534f', '#e8a33d', '#d8cf3a', '#5cb85c',
  '#3fb6c7', '#4a7fd6', '#9b6bd1', '#d965a8',
];

/**
 * Farbpalette zum Auswählen, wie die Farbwahl alter DAWs: acht Farbtöne in kräftig, dunkel und
 * hell, dazu gedeckte Töne. Die erste Reihe sind die Standardfarben neuer Spuren.
 */
export const TRACK_PALETTE = [
  ...TRACK_COLORS,
  '#8e2f2c', '#a8661c', '#8f8a1f', '#2f7a37', '#1f7684', '#2a4f94', '#5f3f91', '#8f3768',
  '#ef9a97', '#f3c98a', '#ece58e', '#9fd89f', '#8ed8e2', '#94b4ec', '#c6abeb', '#eda6cc',
  '#7d6bb0', '#5a6270', '#8a8f99', '#bfc3ca', '#6b5a43', '#a07d52', '#4f6b4a', '#c9c4b5',
];

/** Gültige Farbe (#rgb oder #rrggbb), sonst null */
export function validColor(c: unknown): string | null {
  return typeof c === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c) ? c.toLowerCase() : null;
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function createTrack(index: number, stereo = false): Track {
  return {
    id: uid(),
    kind: 'audio',
    name: `Audio ${index + 1}`,
    color: TRACK_COLORS[index % TRACK_COLORS.length],
    volumeDb: 0,
    pan: 0,
    stereo,
    hidden: false,
    mute: false,
    solo: false,
    armed: false,
    eq: createEq(),
    comp: createComp(),
    fx: [],
    sends: createSends(),
    auto: createAuto(),
    clips: [],
    takes: [],
    folderId: null,
    groupId: null,
    collapsed: false,
    bus: false,
  };
}

export function createProject(): Project {
  return {
    id: uid(),
    name: 'Neue Session',
    bpm: 120,
    beatsPerBar: 4,
    gridValue: DEFAULT_GRID,
    masterDb: 0,
    master: createMaster(),
    returns: createReturns(),
    tracks: [0, 1, 2, 3].map((i) => createTrack(i)),
    groups: [],
    latencyMs: null,
    metronome: false,
    countIn: false,
    loop: null,
    loopOn: false,
    punch: false,
    markers: [],
    sections: [],
    panLaw: PAN_LAW,
  };
}

/** Aktuelle Pan-Law der Mono-Spuren (siehe Project.panLaw) */
export const PAN_LAW = 3 as const;
/** Um so viel dB werden Mono-Spuren alter Sessions lauter, damit sie in der Mitte gleich klingen */
export const PAN_LAW_DB = 3;

/**
 * Alte Session (Mono-Spuren in der Mitte 0 dB) auf die -3-dB-Pan-Law umstellen: Fader und
 * Volume-Automation jeder Mono-Spur 3 dB hoch, damit sie in der Mitte genauso laut bleibt.
 * Ganz außen gepannte Spuren klingen danach 3 dB leiser als vorher (früher +6 dB auf einer Seite).
 */
function migratePanLaw(p: Project): void {
  for (const t of p.tracks) {
    if (t.kind === 'folder' || t.stereo) continue;
    shiftVolume(t, PAN_LAW_DB);
  }
  p.panLaw = PAN_LAW;
}

/** Fader und Volume-Automation einer Spur um db verschieben (−∞ bleibt −∞, oben bei +12 dB begrenzt). */
export function shiftVolume(t: Track, db: number): void {
  const shift = (v: number) => (v <= VOL_MIN ? v : Math.max(VOL_MIN, Math.min(VOL_MAX, v + db)));
  t.volumeDb = shift(t.volumeDb);
  t.auto.volume = t.auto.volume.map((pt) => ({ ...pt, v: shift(pt.v) }));
}

/** Alle Aufnahmen, auf die eine Spur verweist: Clips und Takes */
export function trackBufferIds(t: Pick<Track, 'clips' | 'takes' | 'instrument'>): string[] {
  const sample = t.instrument?.sampler?.bufferId;
  return [...(t.clips ?? []).flatMap(clipBuffers), ...(t.takes ?? []).map((c) => c.bufferId), ...(sample ? [sample] : [])];
}

export function dbToGain(db: number): number {
  return db <= -100 ? 0 : Math.pow(10, db / 20);
}

export function projectLength(p: Project): number {
  let end = 0;
  for (const t of p.tracks) if (!t.hidden) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
  return end;
}

/** Ein Track ist hörbar, wenn er nicht gemutet ist und (kein Solo aktiv ist oder er selbst Solo hat). */
export function isAudible(p: Project, t: Track): boolean {
  return monitorAudible(p.tracks, t);
}

/** Die Spuren, die Edit-Fenster und Mixer zeigen (ohne ausgeblendete). */
export function visibleTracks(p: Pick<Project, 'tracks'>): Track[] {
  return p.tracks.filter((t) => !t.hidden);
}

/**
 * Spuren aus Sessions, die vor den Stereo-Spuren gespeichert wurden: Dort liefen Stereo-Dateien
 * schon in Stereo. Ob eine solche Spur Stereo wird, entscheiden erst die geladenen Aufnahmen
 * (siehe inferStereo).
 */
export function legacyStereoIds(saved: Pick<Project, 'tracks'>): string[] {
  return (saved.tracks ?? []).filter((t) => typeof (t as Partial<Track>).stereo !== 'boolean').map((t) => t.id);
}

/** Setzt alte Spuren auf Stereo, wenn einer ihrer Clips zwei Kanäle hat. Liefert true bei Änderung. */
export function inferStereo(p: Project, ids: readonly string[], channels: (bufferId: string) => number | undefined): boolean {
  let changed = false;
  for (const t of p.tracks) {
    if (!ids.includes(t.id) || t.stereo) continue;
    if (t.clips.some((c) => (channels(c.bufferId) ?? 1) >= 2)) {
      t.stereo = true;
      // Solche Spuren stammen immer aus Sessions vor der -3-dB-Pan-Law und wurden beim Laden als
      // Mono-Spur angehoben; als Stereo-Spur (Balance, Mitte 0 dB) gilt der alte Pegel
      shiftVolume(t, -PAN_LAW_DB);
      changed = true;
    }
  }
  return changed;
}

/**
 * Ergänzt gespeicherte Sessions (IndexedDB, Backups) um Felder, die es beim Speichern noch
 * nicht gab, z. B. den Kanal-EQ oder den Kompressor, und setzt ungültige Werte auf Standard zurück.
 */
export function normalizeProject(saved: Project): Project {
  const p: Project = { ...createProject(), ...saved };
  p.tracks = p.tracks.map((t, i) => {
    const folder = t.kind === 'folder';
    const track: Track = {
      ...t,
      kind: folder ? 'folder' : 'audio',
      color: validColor(t.color) ?? (folder ? FOLDER_COLOR : TRACK_COLORS[i % TRACK_COLORS.length]),
      // Ein Routing-Ordner rechnet immer stereo (Summe seiner Spuren)
      stereo: folder ? !!t.bus : t.stereo === true,
      hidden: t.hidden === true,
      eq: normalizeEq(t.eq),
      comp: normalizeComp(t.comp),
      fx: normalizeRack(t.fx),
      sends: normalizeSends(t.sends),
      auto: normalizeAuto(t.auto),
      clips: folder ? [] : (t.clips ?? []).map((c) => normalizeClipMidi(normalizeClipWarp(normalizeClipFades(c)))),
      takes: folder ? [] : normalizeTakes(t.takes),
      folderId: typeof t.folderId === 'string' && t.folderId !== t.id ? t.folderId : null,
      groupId: typeof t.groupId === 'string' ? t.groupId : null,
      collapsed: folder && t.collapsed === true,
      bus: folder && t.bus === true,
      armed: folder || t.instrument ? false : t.armed === true,
    };
    const inst = folder ? undefined : normalizeInstrument(t.instrument);
    if (inst) track.instrument = inst;
    else delete track.instrument;
    return track;
  });
  p.groups = normalizeGroups(saved.groups);
  normalizeMembership(p);
  p.master = normalizeMaster(saved.master);
  p.returns = normalizeReturns(saved.returns);
  p.loop = normalizeLoop(p.loop);
  p.loopOn = !!p.loopOn && p.loop !== null;
  p.punch = !!p.punch;
  p.gridValue = normalizeGridValue(p.gridValue);
  p.markers = normalizeMarkers(p.markers);
  p.sections = normalizeSections(p.sections);
  if (saved.panLaw !== PAN_LAW) migratePanLaw(p);
  return p;
}

/** Höchstens so viele Ordner-Ebenen ineinander (Ordner im Ordner im Ordner) */
export const MAX_NEST = 3;

/** Wie viele Ordner die Spur umschließen (0 = liegt in keinem Ordner) */
export function nestDepth(tracks: readonly Pick<Track, 'id' | 'kind' | 'folderId'>[], t: Pick<Track, 'id' | 'kind' | 'folderId'>): number {
  return ancestors(tracks as Track[], t as Track).length;
}

/** Wie viele Ordner-Ebenen ein Ordner samt seinen Unterordnern selbst belegt (eine Spur: 0) */
export function nestHeight(tracks: readonly Pick<Track, 'id' | 'kind' | 'folderId'>[], t: Pick<Track, 'id' | 'kind' | 'folderId'>): number {
  if (t.kind !== 'folder') return 0;
  let h = 1;
  for (const x of tracks) if (x.kind === 'folder' && x !== t && insideFolder(tracks as Track[], x as Track, t.id)) h = Math.max(h, 1 + nestDepth(tracks, x) - nestDepth(tracks, t));
  return h;
}

/**
 * Darf t in den Ordner folderId (null = heraus)? Nicht in sich selbst oder einen eigenen
 * Unterordner, und nicht tiefer als MAX_NEST Ordner-Ebenen.
 */
export function canNest(tracks: readonly Pick<Track, 'id' | 'kind' | 'folderId'>[], t: Pick<Track, 'id' | 'kind' | 'folderId'>, folderId: string | null): boolean {
  if (folderId === null) return true;
  const f = tracks.find((x) => x.id === folderId);
  if (!f || f.kind !== 'folder' || f.id === t.id) return false;
  if (insideFolder(tracks as Track[], f as Track, t.id)) return false;
  return nestDepth(tracks, f) + 1 + nestHeight(tracks, t) <= MAX_NEST;
}

/**
 * Ordner- und Gruppenzugehörigkeit aufräumen: Verweise auf fehlende Ordner/Gruppen fallen weg,
 * ebenso Kreise und zu tiefe Verschachtelung. Die Spuren eines Ordners stehen direkt darunter
 * (Reihenfolge untereinander bleibt).
 */
export function normalizeMembership(p: Pick<Project, 'tracks' | 'groups'>): void {
  const folders = new Set(p.tracks.filter((t) => t.kind === 'folder').map((t) => t.id));
  const groups = new Set(p.groups.map((g) => g.id));
  for (const t of p.tracks) {
    if (t.folderId && (t.folderId === t.id || !folders.has(t.folderId))) t.folderId = null;
    if (t.groupId && !groups.has(t.groupId)) t.groupId = null;
  }
  // Kreise (A in B, B in A) auflösen
  for (const t of p.tracks) {
    if (t.kind !== 'folder' || !t.folderId) continue;
    const seen = new Set([t.id]);
    let cur: Track | undefined = t;
    while (cur?.folderId) {
      if (seen.has(cur.folderId)) {
        t.folderId = null;
        break;
      }
      seen.add(cur.folderId);
      cur = p.tracks.find((x) => x.id === cur!.folderId);
    }
  }
  // Zu tief verschachtelte Ordner kommen eine Ebene höher heraus
  for (const t of p.tracks) {
    while (t.kind === 'folder' && t.folderId && nestDepth(p.tracks, t) + 1 > MAX_NEST) t.folderId = folderOf(p.tracks, folderOf(p.tracks, t)!)?.id ?? null;
  }
  p.tracks = orderFolders(p.tracks);
}

/** Spuren so sortieren, dass jeder Ordner seinen Inhalt (samt Unterordnern) direkt unter sich hat. */
export function orderFolders<T extends Pick<Track, 'id' | 'kind' | 'folderId'>>(tracks: readonly T[]): T[] {
  const out: T[] = [];
  const ids = new Set(tracks.map((t) => t.id));
  const add = (t: T, depth: number) => {
    out.push(t);
    if (t.kind === 'folder' && depth < 16) for (const m of tracks) if (m.folderId === t.id && m !== t) add(m, depth + 1);
  };
  for (const t of tracks) if (!t.folderId || !ids.has(t.folderId)) add(t, 0);
  // Was in einem Kreis hängt, nicht verlieren
  for (const t of tracks) if (!out.includes(t)) out.push(t);
  return out;
}

/** Direkte Spuren und Unterordner eines Ordners in Spurreihenfolge */
export function folderMembers(p: Pick<Project, 'tracks'>, folderId: string): Track[] {
  return p.tracks.filter((t) => t.folderId === folderId);
}

/** Alles im Ordner, auch in seinen Unterordnern */
export function folderContents(p: Pick<Project, 'tracks'>, folderId: string): Track[] {
  return p.tracks.filter((t) => insideFolder(p.tracks, t, folderId));
}

/**
 * Was Edit-Fenster und Mixer zeigen: ohne ausgeblendete Spuren und ohne die Spuren eingeklappter
 * Ordner (die laufen weiter, wie in Pro Tools).
 */
export function shownTracks(p: Pick<Project, 'tracks'>): Track[] {
  return p.tracks.filter((t) => !t.hidden && !(t.folderId && ancestors(p.tracks, t).some((f) => f.collapsed)));
}

/**
 * Wohin eine Spur ausgibt: in den nächsten Routing-Ordner, in dem sie liegt (auch über einfache
 * Ordner hinweg), sonst auf die Summe (null). Ein einfacher Ordner (ohne Bus) ist nur Ordnung und
 * ändert am Signalweg nichts. Ein Routing-Ordner im Routing-Ordner läuft in den äußeren.
 */
export function outputOf(p: Pick<Project, 'tracks'>, t: Track): string | null {
  const f = ancestors(p.tracks, t).find((x) => x.bus);
  return f && !f.hidden ? f.id : null;
}

/** Routing-Ordner, durch die eine Spur nacheinander läuft (innerster zuerst) */
export function busChain(p: Pick<Project, 'tracks'>, t: Track): Track[] {
  return ancestors(p.tracks, t).filter((x) => x.bus && !x.hidden);
}

/** Ordner, die einen Kanalzug haben (Routing-Ordner) */
export function isBus(t: Pick<Track, 'kind' | 'bus'>): boolean {
  return t.kind === 'folder' && t.bus;
}

/** Neuer Ordner. bus = Routing-Ordner mit eigenem Kanalzug (Subgruppe), sonst nur zum Ordnen. */
export function createFolder(name: string, bus: boolean, color = FOLDER_COLOR): Track {
  return { ...createTrack(0, bus), kind: 'folder', name, color, bus, stereo: bus };
}

export const FOLDER_COLOR = '#7d6bb0';

function normalizeClipWarp(c: Clip): Clip {
  const w = normalizeWarp(c.warp);
  if (w) c.warp = w;
  else delete c.warp;
  return c;
}

function normalizeClipMidi(c: Clip): Clip {
  if (c.midi === undefined) return c;
  const m = normalizeMidi(c.midi);
  if (m) {
    c.midi = m;
    c.bufferId = midiBufferId(c.id);
    delete c.warp;
  } else delete c.midi;
  return c;
}

/** Instrument-Spur (spielt MIDI-Clips) */
export function isInstrument(t: Pick<Track, 'kind' | 'instrument'>): boolean {
  return t.kind !== 'folder' && !!t.instrument;
}
