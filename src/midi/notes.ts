// Noten eines MIDI-Clips und die Werkzeuge der Piano Roll (Quantisieren, Legato, Strum, Arpeggio,
// Zerhacken, Humanisieren, Akkorde, Tonleitern). Reine Rechenlogik ohne DOM, damit sie sich testen
// lässt. Positionen in Ticks (PPQ je Viertelnote) ab dem Anfang des Patterns, nicht in Sekunden:
// So bleiben die Noten bei einem Tempowechsel auf ihren Zählzeiten.

/** Ticks je Viertelnote */
export const PPQ = 960;

export interface Note {
  /** Tonhöhe als MIDI-Notennummer (60 = C3 in der Schreibweise der Piano Roll, siehe noteName) */
  p: number;
  /** Beginn in Ticks ab Pattern-Anfang */
  t: number;
  /** Länge in Ticks */
  d: number;
  /** Anschlagstärke 1…127 */
  v: number;
  /** Slide-Note: schlägt nicht neu an, sondern zieht die klingenden Noten auf ihre Tonhöhe */
  s?: 1;
  /** Stummgeschaltet: bleibt sichtbar, klingt nicht */
  m?: 1;
}

/** Noten eines MIDI-Clips (Clip.midi) */
export interface MidiData {
  notes: Note[];
}

export const NOTE_MIN = 0;
export const NOTE_MAX = 127;
export const VEL_DEFAULT = 100;

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'H'];

/** Notenname mit Oktave, C3 = 60 (wie in vielen DAWs, H statt B wie im Deutschen) */
export function noteName(p: number): string {
  return `${NAMES[((p % 12) + 12) % 12]}${Math.floor(p / 12) - 2}`;
}

export function isBlack(p: number): boolean {
  return [1, 3, 6, 8, 10].includes(((p % 12) + 12) % 12);
}

export function ticksToSec(ticks: number, bpm: number): number {
  return (ticks / PPQ) * (60 / bpm);
}

export function secToTicks(sec: number, bpm: number): number {
  return (sec * bpm * PPQ) / 60;
}

/** Notenwerte des Rasters der Piano Roll in Ticks ("T" = Triole) */
export const SNAP_VALUES = ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32', '1/4T', '1/8T', '1/16T', 'AUS'] as const;
export type SnapValue = (typeof SNAP_VALUES)[number];

export function snapTicks(v: SnapValue): number {
  if (v === 'AUS') return 1;
  const trip = v.endsWith('T');
  const denom = Number(v.slice(2, trip ? -1 : undefined));
  const t = (4 / denom) * PPQ;
  return trip ? (t * 2) / 3 : t;
}

/** Auf das Raster abrunden (Zeichnen: die Note beginnt in der angetippten Zelle) */
export function floorTo(t: number, step: number): number {
  return Math.floor(t / step + 1e-6) * step;
}

/** Auf die nächste Rasterlinie runden */
export function roundTo(t: number, step: number): number {
  return Math.round(t / step) * step;
}

export function clampPitch(p: number): number {
  return Math.max(NOTE_MIN, Math.min(NOTE_MAX, Math.round(p)));
}

export function clampVel(v: number): number {
  return Math.max(1, Math.min(127, Math.round(v)));
}

/** Ende der letzten Note in Ticks */
export function notesEnd(notes: readonly Note[]): number {
  let e = 0;
  for (const n of notes) e = Math.max(e, n.t + n.d);
  return e;
}

export function sortNotes(notes: Note[]): Note[] {
  return notes.sort((a, b) => a.t - b.t || a.p - b.p);
}

// ---------- Akkorde ----------

/** Akkord-Stempel: Intervalle über dem Grundton */
export const CHORDS: { id: string; label: string; steps: number[] }[] = [
  { id: 'maj', label: 'Dur', steps: [0, 4, 7] },
  { id: 'min', label: 'Moll', steps: [0, 3, 7] },
  { id: '5', label: 'Power (5)', steps: [0, 7, 12] },
  { id: 'sus2', label: 'sus2', steps: [0, 2, 7] },
  { id: 'sus4', label: 'sus4', steps: [0, 5, 7] },
  { id: 'dim', label: 'Vermindert', steps: [0, 3, 6] },
  { id: 'aug', label: 'Übermäßig', steps: [0, 4, 8] },
  { id: '6', label: '6', steps: [0, 4, 7, 9] },
  { id: 'm6', label: 'm6', steps: [0, 3, 7, 9] },
  { id: '7', label: '7', steps: [0, 4, 7, 10] },
  { id: 'maj7', label: 'maj7', steps: [0, 4, 7, 11] },
  { id: 'm7', label: 'm7', steps: [0, 3, 7, 10] },
  { id: 'm7b5', label: 'm7♭5', steps: [0, 3, 6, 10] },
  { id: 'add9', label: 'add9', steps: [0, 4, 7, 14] },
  { id: '9', label: '9', steps: [0, 4, 7, 10, 14] },
  { id: 'm9', label: 'm9', steps: [0, 3, 7, 10, 14] },
];

export function chordSteps(id: string | null): number[] {
  return CHORDS.find((c) => c.id === id)?.steps ?? [0];
}

// ---------- Tonleitern ----------

export const SCALES: { id: string; label: string; steps: number[] }[] = [
  { id: 'chrom', label: 'Chromatisch', steps: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  { id: 'dur', label: 'Dur', steps: [0, 2, 4, 5, 7, 9, 11] },
  { id: 'moll', label: 'Moll', steps: [0, 2, 3, 5, 7, 8, 10] },
  { id: 'harm', label: 'Harm. Moll', steps: [0, 2, 3, 5, 7, 8, 11] },
  { id: 'dor', label: 'Dorisch', steps: [0, 2, 3, 5, 7, 9, 10] },
  { id: 'mixo', label: 'Mixolydisch', steps: [0, 2, 4, 5, 7, 9, 10] },
  { id: 'penta', label: 'Pentatonik', steps: [0, 2, 4, 7, 9] },
  { id: 'mpenta', label: 'Moll-Penta', steps: [0, 3, 5, 7, 10] },
  { id: 'blues', label: 'Blues', steps: [0, 3, 5, 6, 7, 10] },
];

export const KEY_NAMES = NAMES;

/** Liegt die Tonhöhe in der Tonleiter? */
export function inScale(p: number, key: number, scale: string): boolean {
  const steps = SCALES.find((s) => s.id === scale)?.steps ?? SCALES[0].steps;
  return steps.includes((((p - key) % 12) + 12) % 12);
}

/** Nächster Ton der Tonleiter (bei Gleichstand der tiefere) */
export function snapToScale(p: number, key: number, scale: string): number {
  for (let d = 0; d < 12; d++) {
    if (inScale(p - d, key, scale)) return p - d;
    if (inScale(p + d, key, scale)) return p + d;
  }
  return p;
}

// ---------- Werkzeuge (wirken auf die übergebenen Noten, ändern sie an Ort und Stelle) ----------

/**
 * Quantisieren: Anfang (und wahlweise Ende) zur nächsten Rasterlinie ziehen. strength 0…1 wie
 * weit (1 = ganz). Swing 0…1 verschiebt jede zweite Rasterposition nach hinten.
 */
export function quantize(notes: Note[], step: number, opts: { strength?: number; ends?: boolean; swing?: number } = {}): void {
  const k = opts.strength ?? 1;
  const swing = opts.swing ?? 0;
  for (const n of notes) {
    const idx = Math.round(n.t / step);
    let target = idx * step;
    if (swing > 0 && idx % 2 === 1) target += (step / 2) * swing;
    const end = n.t + n.d;
    n.t = Math.max(0, Math.round(n.t + (target - n.t) * k));
    if (opts.ends) {
      const e = Math.max(n.t + step, roundTo(end, step));
      n.d = Math.max(1, Math.round(end + (e - end) * k - n.t));
    }
  }
}

/** Legato: jede Note reicht bis zur nächsten (späteren) Note, die letzte bleibt */
export function legato(notes: Note[]): void {
  const starts = [...new Set(notes.map((n) => n.t))].sort((a, b) => a - b);
  for (const n of notes) {
    const next = starts.find((s) => s > n.t);
    if (next !== undefined) n.d = next - n.t;
  }
}

/**
 * Strum: Noten, die zusammen anschlagen (Akkord), nacheinander versetzen wie beim Gitarren-
 * anschlag. amount = Ticks zwischen zwei Saiten, up = von oben nach unten. Das Ende bleibt.
 */
export function strum(notes: Note[], amount: number, up = false): void {
  const groups = new Map<number, Note[]>();
  for (const n of notes) {
    const g = groups.get(n.t) ?? [];
    g.push(n);
    groups.set(n.t, g);
  }
  for (const g of groups.values()) {
    g.sort((a, b) => (up ? b.p - a.p : a.p - b.p));
    g.forEach((n, i) => {
      const shift = Math.min(Math.round(i * amount), n.d - 1);
      n.t += shift;
      n.d -= shift;
    });
  }
}

export type ArpMode = 'up' | 'down' | 'updown' | 'random';

/**
 * Arpeggio: jeden Akkord in einzelne Noten im Rasterabstand zerlegen, solange der Akkord klingt.
 * Liefert die neuen Noten (ersetzen die übergebenen). rand für Tests austauschbar.
 */
export function arpeggiate(notes: Note[], step: number, mode: ArpMode, gate = 0.9, rand: () => number = Math.random): Note[] {
  const groups = new Map<number, Note[]>();
  for (const n of notes) {
    const g = groups.get(n.t) ?? [];
    g.push(n);
    groups.set(n.t, g);
  }
  const out: Note[] = [];
  for (const [t0, g] of groups) {
    const up = [...g].sort((a, b) => a.p - b.p);
    const len = Math.max(...g.map((n) => n.d));
    const order = mode === 'down' ? [...up].reverse() : mode === 'updown' && up.length > 2 ? [...up, ...up.slice(1, -1).reverse()] : up;
    const count = Math.max(1, Math.round(len / step));
    for (let i = 0; i < count; i++) {
      const src = mode === 'random' ? up[Math.floor(rand() * up.length)] : order[i % order.length];
      out.push({ ...src, t: t0 + i * step, d: Math.max(1, Math.round(step * gate)) });
    }
  }
  return out;
}

/** Zerhacken: jede Note in Rasterschritte teilen (Liefert die neuen Noten) */
export function chop(notes: Note[], step: number): Note[] {
  const out: Note[] = [];
  for (const n of notes) {
    if (n.s) {
      out.push({ ...n });
      continue;
    }
    for (let t = n.t; t < n.t + n.d - 1; t += step) out.push({ ...n, t, d: Math.min(step, n.t + n.d - t) });
  }
  return out;
}

/** Humanisieren: Anfang um bis zu ±timing Ticks und Anschlag um bis zu ±vel verschieben */
export function humanize(notes: Note[], timing: number, vel: number, rand: () => number = Math.random): void {
  for (const n of notes) {
    const dt = Math.round((rand() * 2 - 1) * timing);
    const t = Math.max(0, n.t + dt);
    n.d = Math.max(1, n.d - (t - n.t));
    n.t = t;
    n.v = clampVel(n.v + (rand() * 2 - 1) * vel);
  }
}

/** Umkehren (zeitlich spiegeln innerhalb des Bereichs der Noten) */
export function reverse(notes: Note[]): void {
  if (!notes.length) return;
  const a = Math.min(...notes.map((n) => n.t));
  const b = notesEnd(notes);
  for (const n of notes) n.t = a + b - (n.t + n.d);
}

/** Spiegeln an der Tonhöhe (höchster Ton wird tiefster) */
export function flip(notes: Note[]): void {
  if (!notes.length) return;
  const lo = Math.min(...notes.map((n) => n.p));
  const hi = Math.max(...notes.map((n) => n.p));
  for (const n of notes) n.p = lo + hi - n.p;
}

/** Noten, die einander auf derselben Tonhöhe überlappen, kürzen (die frühere endet, wo die spätere beginnt) */
export function trimOverlaps(notes: Note[]): void {
  const byPitch = new Map<number, Note[]>();
  for (const n of notes) {
    const l = byPitch.get(n.p) ?? [];
    l.push(n);
    byPitch.set(n.p, l);
  }
  for (const l of byPitch.values()) {
    l.sort((a, b) => a.t - b.t);
    for (let i = 0; i + 1 < l.length; i++) if (l[i].t + l[i].d > l[i + 1].t) l[i].d = Math.max(1, l[i + 1].t - l[i].t);
  }
}

/** Gültige Noten aus gespeicherten Daten */
export function normalizeMidi(m: unknown): MidiData | undefined {
  if (!m || typeof m !== 'object' || !Array.isArray((m as MidiData).notes)) return undefined;
  const notes: Note[] = [];
  for (const raw of (m as MidiData).notes) {
    if (!raw || typeof raw !== 'object') continue;
    const n = raw as Note;
    if (![n.p, n.t, n.d].every((x) => typeof x === 'number' && Number.isFinite(x))) continue;
    const note: Note = { p: clampPitch(n.p), t: Math.max(0, Math.round(n.t)), d: Math.max(1, Math.round(n.d)), v: clampVel(typeof n.v === 'number' ? n.v : VEL_DEFAULT) };
    if (n.s) note.s = 1;
    if (n.m) note.m = 1;
    notes.push(note);
  }
  return { notes: sortNotes(notes) };
}

/** Kurzer Fingerabdruck der Noten (Kachel-Schlüssel der Clip-Vorschau im Edit-Fenster) */
export function notesSig(notes: readonly Note[]): string {
  let h = 0x811c9dc5;
  for (const n of notes) {
    for (const x of [n.p, n.t, n.d, n.v, n.s ?? 0, n.m ?? 0]) h = Math.imul(h ^ x, 0x01000193);
  }
  return `${notes.length}.${(h >>> 0).toString(36)}`;
}

/** Note auf der Zeitleiste (Sekunden), für Instrument-Plugins in der nativen Engine */
export interface TimelineNote {
  t: number;
  d: number;
  p: number;
  v: number;
}

/**
 * Noten der MIDI-Clips auf der Zeitleiste: nur was im sichtbaren Fenster des Clips anschlägt,
 * Ende am Clip-Ende gekappt, stumme Noten weg. Slide-Noten schlagen hier normal an.
 */
export function timelineNotes(clips: readonly { start: number; offset: number; duration: number; midi?: MidiData }[], bpm: number): TimelineNote[] {
  const out: TimelineNote[] = [];
  for (const c of clips) {
    if (!c.midi) continue;
    const origin = c.start - c.offset;
    const end = c.start + c.duration;
    for (const n of c.midi.notes) {
      if (n.m) continue;
      const t = origin + ticksToSec(n.t, bpm);
      if (t < c.start - 1e-9 || t >= end) continue;
      const e = Math.min(end, origin + ticksToSec(n.t + n.d, bpm));
      if (e > t) out.push({ t, d: e - t, p: n.p, v: n.v });
    }
  }
  return out.sort((a, b) => a.t - b.t || a.p - b.p);
}
