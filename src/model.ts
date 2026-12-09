// Datenmodell der Session. Alles hier ist reines JSON und landet so in IndexedDB.
// Die Audiodaten selbst liegen getrennt (siehe storage/db.ts), Clips verweisen nur per bufferId.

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
}

export interface Track {
  id: string;
  name: string;
  color: string;
  /** Fader in dB (-Infinity = ganz unten) */
  volumeDb: number;
  /** -1 (links) … +1 (rechts) */
  pan: number;
  mute: boolean;
  solo: boolean;
  armed: boolean;
  clips: Clip[];
}

export interface Project {
  id: string;
  name: string;
  bpm: number;
  beatsPerBar: number;
  masterDb: number;
  tracks: Track[];
  /** Manueller Latenzausgleich in ms. null = automatisch schätzen */
  latencyMs: number | null;
  metronome: boolean;
  countIn: boolean;
}

export const MAX_TRACKS = 8;

// Farben wie die Farbstreifen über den Kanalzügen
export const TRACK_COLORS = [
  '#d9534f', '#e8a33d', '#d8cf3a', '#5cb85c',
  '#3fb6c7', '#4a7fd6', '#9b6bd1', '#d965a8',
];

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function createTrack(index: number): Track {
  return {
    id: uid(),
    name: `Audio ${index + 1}`,
    color: TRACK_COLORS[index % TRACK_COLORS.length],
    volumeDb: 0,
    pan: 0,
    mute: false,
    solo: false,
    armed: false,
    clips: [],
  };
}

export function createProject(): Project {
  return {
    id: uid(),
    name: 'Neue Session',
    bpm: 120,
    beatsPerBar: 4,
    masterDb: 0,
    tracks: [0, 1, 2, 3].map(createTrack),
    latencyMs: null,
    metronome: false,
    countIn: false,
  };
}

export function dbToGain(db: number): number {
  return db <= -100 ? 0 : Math.pow(10, db / 20);
}

export function projectLength(p: Project): number {
  let end = 0;
  for (const t of p.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
  return end;
}

/** Ein Track ist hörbar, wenn er nicht gemutet ist und (kein Solo aktiv ist oder er selbst Solo hat). */
export function isAudible(p: Project, t: Track): boolean {
  const anySolo = p.tracks.some((x) => x.solo);
  return !t.mute && (!anySolo || t.solo);
}
