// Datenmodell der Session. Alles hier ist reines JSON und landet so in IndexedDB.
// Die Audiodaten selbst liegen getrennt (siehe storage/db.ts), Clips verweisen nur per bufferId.
import { type TrackAuto, createAuto, normalizeAuto } from './automation';
import { type AuxReturn, type Send, createReturns, createSends, normalizeReturns, normalizeSends } from './aux';
import { type ChannelComp, createComp, normalizeComp } from './comp';
import { type ChannelEq, createEq, normalizeEq } from './eq';
import { type FadeShape, normalizeClipFades } from './fades';
import { type FxUnit, normalizeRack } from './fx/registry';
import { DEFAULT_GRID, type GridValue, normalizeGridValue } from './grid';
import { type MasterBus, createMaster, normalizeMaster } from './master';
import { type Marker, type Range, type Section, normalizeLoop, normalizeMarkers, normalizeSections } from './timeline';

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
}

export interface Track {
  id: string;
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

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function createTrack(index: number, stereo = false): Track {
  return {
    id: uid(),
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
    latencyMs: null,
    metronome: false,
    countIn: false,
    loop: null,
    loopOn: false,
    punch: false,
    markers: [],
    sections: [],
  };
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
  const anySolo = p.tracks.some((x) => x.solo && !x.hidden);
  return !t.hidden && !t.mute && (!anySolo || t.solo);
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
  p.tracks = p.tracks.map((t) => ({ ...t, stereo: t.stereo === true, hidden: t.hidden === true, eq: normalizeEq(t.eq), comp: normalizeComp(t.comp), fx: normalizeRack(t.fx), sends: normalizeSends(t.sends), auto: normalizeAuto(t.auto), clips: (t.clips ?? []).map(normalizeClipFades) }));
  p.master = normalizeMaster(saved.master);
  p.returns = normalizeReturns(saved.returns);
  p.loop = normalizeLoop(p.loop);
  p.loopOn = !!p.loopOn && p.loop !== null;
  p.punch = !!p.punch;
  p.gridValue = normalizeGridValue(p.gridValue);
  p.markers = normalizeMarkers(p.markers);
  p.sections = normalizeSections(p.sections);
  return p;
}
