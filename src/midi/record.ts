// Notenaufnahme: sammelt gespielte Tasten auf der Zeitleiste (Sekunden) und legt sie danach in
// einen MIDI-Clip. Reine Logik ohne Audio, damit sie sich testen lässt.

import type { Clip } from '../model';
import { type Note, PPQ, clampVel, secToTicks, sortNotes } from './notes';

/** Gespielte Note auf der Zeitleiste */
export interface TimedNote {
  p: number;
  /** Beginn in Sekunden (Projektzeit) */
  t: number;
  /** Länge in Sekunden */
  d: number;
  v: number;
}

/** So viel zu früh angeschlagen zählt noch als Anschlag auf dem Startpunkt (Sekunden) */
export const EARLY_GRACE = 0.12;
/** Kürzeste aufgenommene Note (Sekunden) */
const MIN_LEN = 0.02;

export interface RecordWindow {
  from: number;
  /** Ende (Punch), Infinity = offen */
  to: number;
  /** Loop-Aufnahme: Bereich, der sich wiederholt (Overdub) */
  loop: { start: number; end: number } | null;
}

export class NoteRecorder {
  readonly notes: TimedNote[] = [];
  private open = new Map<number, { t: number; v: number; last: number }>();

  constructor(readonly win: RecordWindow) {}

  /** Zeit in den Aufnahmebereich falten: null = außerhalb (Vorlauf, nach Punch-Out) */
  private inside(pos: number): number | null {
    const { from, to } = this.win;
    if (pos < from - EARLY_GRACE || pos >= to) return null;
    return Math.max(from, pos);
  }

  noteOn(p: number, v: number, pos: number): void {
    // Gleiche Taste nochmal ohne Loslassen (verlorenes Note-Off): alte Note beenden
    if (this.open.has(p)) this.noteOff(p, pos);
    const t = this.inside(pos);
    if (t === null) return;
    this.open.set(p, { t, v: clampVel(v), last: t });
  }

  noteOff(p: number, pos: number): void {
    const o = this.open.get(p);
    if (!o) return;
    this.open.delete(p);
    const loop = this.win.loop;
    let end = pos;
    if (loop && pos < o.t - 1e-6) {
      // Über das Loop-Ende hinaus gehalten: die Note endet am Loop-Ende
      end = loop.end;
    }
    end = Math.min(end, this.win.to, loop ? loop.end : Infinity);
    this.notes.push({ p, t: o.t, d: Math.max(MIN_LEN, end - o.t), v: o.v });
  }

  /**
   * Loop-Sprung bemerkt (pos = Stelle im neuen Durchlauf): Noten aus dem alten Durchlauf enden am
   * Loop-Ende. Wer schon im neuen Durchlauf angeschlagen hat (der Sprung fällt erst etwas später
   * auf), bleibt offen.
   */
  wrap(pos: number): void {
    const loop = this.win.loop;
    if (!loop) return;
    for (const [p, o] of [...this.open]) if (o.t > pos + 1e-6) this.noteOff(p, loop.end);
  }

  /** Stop: alles noch Gehaltene endet hier */
  finish(pos: number): TimedNote[] {
    for (const p of [...this.open.keys()]) this.noteOff(p, pos);
    return this.notes;
  }

  /** Noten dieses Durchlaufs zum Anzeigen: fertige und gehaltene (bis pos) */
  pending(pos: number): TimedNote[] {
    const out = this.notes.slice();
    for (const [p, o] of this.open) out.push({ p, t: o.t, d: Math.max(MIN_LEN, pos - o.t), v: o.v });
    return out;
  }

  get held(): number {
    return this.open.size;
  }
}

export interface PlaceResult {
  clip: Clip;
  created: boolean;
}

/**
 * Aufgenommene Noten in die Spur legen. Liegt dort ein MIDI-Clip, der sich mit den Noten
 * überschneidet, kommen sie in ihn hinein (Overdub) und der Clip wächst bei Bedarf auf ganze Takte.
 * Sonst entsteht ein neuer, am Takt ausgerichteter Clip. makeClip legt den neuen Clip an.
 */
export function placeNotes(
  clips: Clip[],
  notes: TimedNote[],
  bpm: number,
  beatsPerBar: number,
  makeClip: (start: number, duration: number) => Clip,
  range?: { start: number; end: number } | null,
): PlaceResult | null {
  if (!notes.length) return null;
  const bar = (60 / bpm) * beatsPerBar;
  const lo = Math.min(...notes.map((n) => n.t));
  const hi = Math.max(...notes.map((n) => n.t + n.d));
  // Bereich in ganzen Takten (Loop-Aufnahme: genau der Loop, wenn er auf Takten liegt)
  let from = Math.floor(lo / bar + 1e-6) * bar;
  let to = Math.max(from + bar, Math.ceil(hi / bar - 1e-6) * bar);
  if (range) {
    from = Math.min(from, range.start);
    to = Math.max(to, range.end);
  }
  const target = clips.find((c) => c.midi && c.start < hi && c.start + c.duration > lo);
  let created = false;
  let clip: Clip;
  if (target) {
    clip = target;
    const midi = clip.midi!;
    // Nach links wachsen: Pattern-Anfang wandert mit, vorhandene Noten rücken um die Ticks nach
    if (lo < clip.start - 1e-6) {
      const grow = clip.start - from;
      clip.start = from;
      clip.duration += grow;
      if (clip.offset >= grow) clip.offset -= grow;
      else {
        const shift = secToTicks(grow - clip.offset, bpm);
        for (const n of midi.notes) n.t += shift;
        clip.offset = 0;
      }
    }
    if (hi > clip.start + clip.duration + 1e-6) clip.duration = Math.max(clip.duration, to - clip.start);
  } else {
    clip = makeClip(from, to - from);
    created = true;
  }
  const midi = clip.midi!;
  const origin = clip.start - clip.offset;
  for (const n of notes) {
    const t = Math.max(0, Math.round(secToTicks(n.t - origin, bpm)));
    const d = Math.max(Math.round(PPQ / 64), Math.round(secToTicks(n.d, bpm)));
    midi.notes.push({ p: n.p, t, d, v: n.v } satisfies Note);
  }
  sortNotes(midi.notes);
  return { clip, created };
}
