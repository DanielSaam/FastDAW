// Takes und Comping ohne DOM und Audio, damit es sich einfach testen lässt.
//
// Loop-Aufnahme wie in Pro Tools: Der Loop-Bereich läuft immer wieder durch, die Aufnahme läuft
// in einem Stück mit. Jeder Durchlauf wird ein eigener Take (alle Takes eines Laufs teilen sich
// einen Audiobuffer und unterscheiden sich nur im Offset). Die Takes liegen als Take-Spuren
// unter der Spur. Was auf der Spur selbst liegt, ist der Comp: ganz normale Clips, die aus den
// Takes zusammengesetzt werden. Wiedergabe, Export, Fades und Undo brauchen dafür nichts Neues.
import { replaceRange } from './clips';
import { type FadeShape, setCrossfade } from './fades';
import { type Clip, uid } from './model';
import type { Range } from './timeline';

/** Ein Durchlauf der Loop-Aufnahme. n = fortlaufende Nummer je Spur ("Take 3"). */
export interface Take extends Clip {
  n: number;
}

/** Letzter, abgebrochener Durchlauf: so lang muss er mindestens sein, damit er ein Take wird (s) */
export const TAKE_MIN_PARTIAL = 1;
/** Ein Durchlauf gilt als vollständig, wenn ihm höchstens so viel fehlt (s) */
const COMPLETE_TOLERANCE = 0.05;
/** Kürzester Comp-Abschnitt (s), damit ein versehentliches Antippen nichts zerstückelt */
export const MIN_COMP = 0.02;
/** Crossfade an den Schnittstellen des Comps (s): kurz genug für Silben, lang genug gegen Knackser */
export const COMP_XFADE = 0.01;
/** Toleranz beim Vergleich von Zeitpunkten (s) */
const EPS = 1e-4;

export interface Pass {
  /** Timeline-Position des Takes */
  start: number;
  /** Startpunkt im Aufnahmebuffer */
  offset: number;
  duration: number;
  /** Ganz durchgelaufen (nicht mitten im Durchlauf gestoppt) */
  complete: boolean;
}

/**
 * Teilt eine durchgehende Loop-Aufnahme in Durchläufe. takeAt = Timeline-Position des ersten
 * Samples, als liefe die Zeit ohne Sprung weiter (vor dem Loop liegt der Vorlauf). Weil die
 * Durchläufe lückenlos aneinander hängen, beginnt Durchlauf k bei loop.start + k · Looplänge.
 * Ein zu kurzer letzter Durchlauf (gleich nach dem Loop-Sprung gestoppt) fällt weg.
 */
export function loopPasses(takeAt: number, length: number, loop: Range, minPartial = TAKE_MIN_PARTIAL): Pass[] {
  const len = loop.end - loop.start;
  const out: Pass[] = [];
  if (!(len > 0) || !(length > 0)) return out;
  const endLin = takeAt + length;
  for (let k = 0; k < 10_000; k++) {
    const s = loop.start + k * len;
    if (s >= endLin) break;
    const a = Math.max(s, takeAt);
    const b = Math.min(s + len, endLin);
    if (b - a <= 0) continue;
    const complete = b - a >= len - COMPLETE_TOLERANCE;
    if (!complete && b - a < Math.min(minPartial, len)) continue;
    out.push({ start: loop.start + (a - s), offset: a - takeAt, duration: b - a, complete });
  }
  return out;
}

/** Nächste freie Take-Nummer einer Spur */
export function nextTakeNumber(takes: readonly Take[]): number {
  return takes.reduce((m, t) => Math.max(m, t.n), 0) + 1;
}

/** Name eines Takes und der Comp-Clips daraus, z. B. "T3 Vocals" (Nummer vorn: bleibt bei schmalen Clips lesbar) */
export function takeName(trackName: string, n: number): string {
  return `T${n} ${trackName}`;
}

/**
 * Stammt der Clip aus diesem Take? Gleiche Aufnahme und gleiche Lage (ein Stück Timeline zeigt auf
 * dieselbe Stelle im Buffer). Takes eines Loop-Laufs teilen sich den Buffer, liegen aber um
 * Vielfache der Looplänge versetzt, darum reicht die Lage zur Unterscheidung.
 */
export function fromTake(c: Clip, t: Take): boolean {
  return c.bufferId === t.bufferId && Math.abs(c.offset - c.start - (t.offset - t.start)) < EPS;
}

/** Bereiche des Takes, die gerade im Comp liegen (für die Markierung in der Take-Spur) */
export function compSegments(clips: readonly Clip[], take: Take): Range[] {
  const tEnd = take.start + take.duration;
  const spans = clips
    .filter((c) => fromTake(c, take))
    .map((c) => ({ start: Math.max(c.start, take.start), end: Math.min(c.start + c.duration, tEnd) }))
    .filter((r) => r.end - r.start > EPS)
    .sort((a, b) => a.start - b.start);
  const out: Range[] = [];
  for (const r of spans) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + EPS) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** Welcher Take liegt an Position t im Comp? (für die Anzeige) */
export function takeAtComp(clips: readonly Clip[], takes: readonly Take[], t: number): Take | undefined {
  const c = clips.find((x) => t >= x.start && t < x.start + x.duration);
  return c && takes.find((tk) => fromTake(c, tk));
}

/**
 * Der Comp-Abschnitt an Position t: der Clip darunter von Schnitt zu Schnitt (bei Crossfades
 * zählt die Mitte der Überlappung), bzw. die Lücke zwischen zwei Clips. Begrenzt auf den Take.
 * Antippen einer Take-Spur tauscht genau diesen Abschnitt aus (wie das Klicken in Logic-Takes).
 */
export function segmentAt(clips: readonly Clip[], take: Take, t: number): Range | null {
  const tEnd = take.start + take.duration;
  if (t < take.start || t > tEnd) return null;
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  const end = (c: Clip) => c.start + c.duration;
  // Schnittstellen: Clip-Grenzen, bei Überlappung deren Mitte
  let from = take.start, to = tEnd;
  const under = sorted.filter((c) => t >= c.start && t < end(c));
  if (under.length) {
    // Bei Überlappung (Crossfade) den Clip nehmen, dessen Hälfte t enthält
    let c = under[0];
    for (const x of under) if (x.start > c.start && t >= (x.start + end(c)) / 2) c = x;
    const i = sorted.indexOf(c);
    const prev = sorted.slice(0, i).reverse().find((x) => end(x) > c.start - EPS);
    const next = sorted.slice(i + 1).find((x) => x.start < end(c) + EPS);
    from = prev ? (Math.min(end(prev), end(c)) + c.start) / 2 : c.start;
    to = next ? (end(c) + next.start) / 2 : end(c);
  } else {
    for (const c of sorted) {
      if (end(c) <= t) from = Math.max(from, end(c));
      if (c.start > t) to = Math.min(to, c.start);
    }
  }
  const r = { start: Math.max(from, take.start), end: Math.min(to, tEnd) };
  return r.end - r.start >= MIN_COMP ? r : null;
}

/**
 * Legt den Bereich [from, to) des Takes in den Comp (die Clips der Spur). Was dort lag, wird
 * ersetzt; grenzt der neue Abschnitt an denselben Take, verschmelzen beide zu einem Clip. An den
 * übrigen Schnittstellen entsteht ein kurzer Crossfade, soweit Material dafür da ist.
 * bufLen liefert die Länge eines Audiobuffers in s (für die Handles). Gibt eine neue Liste zurück,
 * die übergebenen Clips bleiben unverändert.
 */
export function compTake(clips: readonly Clip[], take: Take, from: number, to: number, bufLen: (bufferId: string) => number): Clip[] {
  const tEnd = take.start + take.duration;
  from = Math.max(from, take.start);
  to = Math.min(to, tEnd);
  const copy = clips.map((c) => ({ ...c }));
  if (to - from < MIN_COMP) return copy;
  // Crossfades erst auf ihre Schnittstelle zurückklappen und hinterher wieder anlegen: so wird
  // an den Schnitten nichts doppelt ersetzt, und ein Tausch zurück ergibt wieder einen Clip
  const xfades = collapseCrossfades(copy);
  let out = replaceRange(copy, from, to);
  const piece: Clip = { id: uid(), bufferId: take.bufferId, name: take.name, start: from, offset: take.offset + (from - take.start), duration: to - from };
  out.push(piece);
  // Nur mit dem neuen Abschnitt verschmelzen: was der Nutzer selbst geschnitten hat, bleibt geschnitten
  out = mergeAdjacent(out, new Set([piece.id]));
  const end = (c: Clip) => c.start + c.duration;
  for (let i = 0; i + 1 < out.length; i++) {
    const a = out[i], b = out[i + 1];
    const cut = b.start;
    if (Math.abs(end(a) - cut) >= EPS) continue;
    const old = xfades.find((x) => Math.abs(x.cut - cut) < EPS);
    if (old) setCrossfade(a, b, old.len, bufLen(a.bufferId), old.shape);
    // Neuer Schnitt des Comps: kurzer Crossfade gegen Knackser
    else if (Math.abs(cut - from) < EPS || Math.abs(cut - to) < EPS) setCrossfade(a, b, COMP_XFADE, bufLen(a.bufferId));
  }
  for (const c of out) for (const k of ['fadeIn', 'fadeOut'] as const) if (c[k] === 0) delete c[k];
  return out;
}

/**
 * Klappt Crossfades (teilweise überlappende Nachbar-Clips) auf die Mitte der Überlappung zurück
 * und merkt sich Lage, Länge und Kurve. Ändert die Clips in der Liste.
 */
function collapseCrossfades(clips: Clip[]): { cut: number; len: number; shape: FadeShape | undefined }[] {
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  const out: { cut: number; len: number; shape: FadeShape | undefined }[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i], b = sorted[i + 1];
    const aEnd = a.start + a.duration, bEnd = b.start + b.duration;
    if (aEnd - b.start < EPS || bEnd <= aEnd || b.start <= a.start) continue;
    const cut = (aEnd + b.start) / 2;
    out.push({ cut, len: aEnd - b.start, shape: b.fadeInShape });
    a.duration = cut - a.start;
    b.offset += cut - b.start;
    b.duration = bEnd - cut;
    b.start = cut;
    delete a.fadeOut;
    delete a.fadeOutShape;
    delete b.fadeIn;
    delete b.fadeInShape;
  }
  return out;
}

/**
 * Verschmilzt Clips, die direkt aneinander liegen und lückenlos dasselbe Material zeigen
 * (gleicher Buffer, gleiche Lage, gleicher Clip-Gain): so zerfällt der Comp beim Hin- und
 * Hertauschen nicht in viele Schnipsel.
 */
export function mergeAdjacent(clips: Clip[], only?: Set<string>): Clip[] {
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  const out: Clip[] = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    const lastEnd = last ? last.start + last.duration : 0;
    if (
      last &&
      last.bufferId === c.bufferId &&
      Math.abs(last.offset - last.start - (c.offset - c.start)) < EPS &&
      Math.abs(c.start - lastEnd) < EPS &&
      (last.gainDb ?? 0) === (c.gainDb ?? 0) &&
      (!only || only.has(last.id) || only.has(c.id))
    ) {
      only?.add(last.id);
      last.duration = c.start + c.duration - last.start;
      delete last.fadeOut;
      delete last.fadeOutShape;
      if (c.fadeOut !== undefined) last.fadeOut = c.fadeOut;
      if (c.fadeOutShape !== undefined) last.fadeOutShape = c.fadeOutShape;
      continue;
    }
    out.push(c);
  }
  return out;
}

/** Bereinigt gespeicherte Takes (alte Sessions, Backups). */
export function normalizeTakes(raw: unknown): Take[] {
  if (!Array.isArray(raw)) return [];
  const out: Take[] = [];
  const seen = new Set<string>();
  for (const t of raw as Take[]) {
    if (!t || typeof t !== 'object' || typeof t.bufferId !== 'string') continue;
    if (![t.start, t.offset, t.duration].every(Number.isFinite) || t.duration <= 0) continue;
    const n = Number.isInteger(t.n) && t.n > 0 ? t.n : nextTakeNumber(out);
    const id = typeof t.id === 'string' && !seen.has(t.id) ? t.id : uid();
    seen.add(id);
    out.push({ id, bufferId: t.bufferId, name: String(t.name ?? `T${n}`), n, start: Math.max(0, t.start), offset: Math.max(0, t.offset), duration: t.duration });
  }
  return out.sort((a, b) => a.n - b.n);
}
