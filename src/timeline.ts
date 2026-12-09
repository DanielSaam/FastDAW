// Timeline-Logik ohne DOM und Audio: Loop-Bereich, Marker (Memory Locations) und Abschnitte.
// Wie in Pro Tools: Marker sind Punkte (gelb im Marker-Lineal), Abschnitte sind benannte,
// farbige Bereiche (Intro, Strophe, Refrain …), der Loop-Bereich ist die Timeline-Auswahl.
import { uid } from './model';

export interface Range {
  start: number;
  end: number;
}

export interface Marker {
  id: string;
  name: string;
  /** Position in Sekunden */
  time: number;
}

export interface Section {
  id: string;
  name: string;
  start: number;
  end: number;
  color: string;
}

/** Kürzester sinnvoller Loop, damit die Wiedergabe nicht in einer Endlosschleife hängt. */
export const MIN_LOOP = 0.05;

/** Typische Songteile als Schnellauswahl beim Anlegen eines Abschnitts. */
export const SECTION_PRESETS = ['Intro', 'Strophe', 'Pre-Chorus', 'Refrain', 'Bridge', 'Solo', 'Outro'] as const;

/** Farben für Abschnitte, gedeckt wie die Farbstreifen auf der Konsole. */
export const SECTION_COLORS = ['#5b7fb8', '#5d9a55', '#c8a13a', '#c3524c', '#8d63b8', '#3d9ea8', '#a0714a', '#7a7a74'];

const PRESET_COLORS: Record<string, string> = {
  intro: '#5b7fb8',
  strophe: '#5d9a55',
  verse: '#5d9a55',
  'pre-chorus': '#c8a13a',
  refrain: '#c3524c',
  chorus: '#c3524c',
  bridge: '#8d63b8',
  solo: '#3d9ea8',
  outro: '#7a7a74',
};

/** Ordnet einen Bereich und begrenzt ihn auf ≥ 0. null, wenn er zu kurz ist. */
export function normalizeRange(a: number, b: number): Range | null {
  const start = Math.max(0, Math.min(a, b));
  const end = Math.max(0, Math.max(a, b));
  return end - start >= MIN_LOOP ? { start, end } : null;
}

/**
 * Wo die Wiedergabe mit Loop beginnt: Steht der Cursor im Loop-Bereich, dort; sonst am
 * Loop-Anfang (wie Loop Playback in Pro Tools).
 */
export function loopStartPosition(from: number, loop: Range): number {
  return from >= loop.start && from < loop.end ? from : loop.start;
}

/** Abschnitt der Timeline, der ab Kontextzeit `at` abgespielt wird. */
export interface Segment {
  /** Timeline-Start in s */
  from: number;
  /** Timeline-Ende in s (Infinity = bis zum Stop) */
  to: number;
  /** AudioContext-Zeit, zu der `from` erklingt */
  at: number;
}

/** Erstes Wiedergabesegment: mit Loop bis zum Loop-Ende, sonst offen. */
export function firstSegment(from: number, at: number, loop: Range | null): Segment {
  if (!loop) return { from, to: Infinity, at };
  return { from, to: loop.end, at };
}

/** Folgesegment im Loop: wieder ab Loop-Anfang, direkt nach dem Ende des vorigen. */
export function nextSegment(prev: Segment, loop: Range): Segment {
  return { from: loop.start, to: loop.end, at: prev.at + (prev.to - prev.from) };
}

/** Timeline-Position zur Kontextzeit `time` anhand der geplanten Segmente. */
export function positionAt(segments: Segment[], time: number): number {
  if (!segments.length) return 0;
  let seg = segments[0];
  for (const s of segments) if (s.at <= time) seg = s;
  const p = seg.from + Math.max(0, time - seg.at);
  return Math.min(p, seg.to);
}

/** Nächster freier Name "Marker N". */
export function nextMarkerName(markers: Marker[]): string {
  const used = new Set(markers.map((m) => m.name));
  let i = markers.length + 1;
  while (used.has(`Marker ${i}`)) i++;
  return `Marker ${i}`;
}

export function createMarker(markers: Marker[], time: number): Marker {
  return { id: uid(), name: nextMarkerName(markers), time: Math.max(0, time) };
}

/** Farbe für einen Abschnitt: feste Farbe für bekannte Songteile, sonst reihum. */
export function sectionColor(name: string, sections: Section[]): string {
  const preset = PRESET_COLORS[name.trim().toLowerCase()];
  if (preset) return preset;
  return SECTION_COLORS[sections.length % SECTION_COLORS.length];
}

export function createSection(sections: Section[], name: string, range: Range): Section {
  return { id: uid(), name, start: range.start, end: range.end, color: sectionColor(name, sections) };
}

/** Nächste Farbe der Palette (zum Durchschalten per Tippen). */
export function cycleColor(color: string): string {
  const i = SECTION_COLORS.indexOf(color);
  return SECTION_COLORS[(i + 1) % SECTION_COLORS.length];
}

export function sortMarkers(markers: Marker[]): Marker[] {
  return [...markers].sort((a, b) => a.time - b.time);
}

export function sortSections(sections: Section[]): Section[] {
  return [...sections].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Nächstgelegener Marker innerhalb von `tolerance` Sekunden. */
export function markerNear(markers: Marker[], t: number, tolerance: number): Marker | undefined {
  let best: Marker | undefined;
  let bestD = tolerance;
  for (const m of markers) {
    const d = Math.abs(m.time - t);
    if (d <= bestD) {
      best = m;
      bestD = d;
    }
  }
  return best;
}

/** Abschnitt unter Position t; bei Überlappung gewinnt der kürzere (der "innere"). */
export function sectionAt(sections: Section[], t: number): Section | undefined {
  let best: Section | undefined;
  for (const s of sections) {
    if (t < s.start || t >= s.end) continue;
    if (!best || s.end - s.start < best.end - best.start) best = s;
  }
  return best;
}

/** Nächster/vorheriger Ort (Marker oder Abschnittsanfang) zum Springen. */
export function adjacentLocation(markers: Marker[], sections: Section[], t: number, dir: 1 | -1): number | null {
  const times = [...markers.map((m) => m.time), ...sections.map((s) => s.start)];
  const eps = 0.01;
  let best: number | null = null;
  for (const x of times) {
    if (dir > 0 ? x > t + eps : x < t - eps) {
      if (best === null || (dir > 0 ? x < best : x > best)) best = x;
    }
  }
  return best;
}

/** Bereinigt gespeicherte Marker (alte Sessions, Backups). */
export function normalizeMarkers(raw: unknown): Marker[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((m): m is Marker => !!m && typeof m === 'object' && Number.isFinite((m as Marker).time))
    .map((m) => ({ id: String(m.id || uid()), name: String(m.name ?? 'Marker'), time: Math.max(0, m.time) }));
}

export function normalizeSections(raw: unknown): Section[] {
  if (!Array.isArray(raw)) return [];
  const out: Section[] = [];
  for (const s of raw as Section[]) {
    if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    const r = normalizeRange(s.start, s.end);
    if (!r) continue;
    const color = typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : SECTION_COLORS[out.length % SECTION_COLORS.length];
    out.push({ id: String(s.id || uid()), name: String(s.name ?? 'Abschnitt'), ...r, color });
  }
  return out;
}

export function normalizeLoop(raw: unknown): Range | null {
  const r = raw as Range | null;
  if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end)) return null;
  return normalizeRange(r.start, r.end);
}

/** Position als Takt|Schlag|Tick (wie der Zähler), z. B. "  5|1|000". */
export function formatBBT(t: number, bpm: number, beatsPerBar: number): string {
  const abs = Math.max(0, t) / (60 / bpm);
  // Rundungsfehler (4,9999999 Schläge) nicht als Tick 959 anzeigen
  const ticksTotal = Math.round(abs * 960);
  const beats = Math.floor(ticksTotal / 960);
  const bar = Math.floor(beats / beatsPerBar) + 1;
  const beat = (beats % beatsPerBar) + 1;
  const ticks = ticksTotal % 960;
  return `${bar}|${beat}|${String(ticks).padStart(3, '0')}`;
}
