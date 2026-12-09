// Reine Clip-Logik ohne DOM und Audio, damit sie sich einfach testen lässt.
import { type Clip, uid } from './model';

/**
 * Überschreibt den Bereich [from, to) (wie beim Aufnehmen/Verschieben in Pro Tools):
 * Clips darin verschwinden, angeschnittene Clips werden gekürzt bzw. geteilt.
 * Der Clip mit der id `except` bleibt unangetastet.
 */
export function replaceRange(clips: Clip[], from: number, to: number, except?: string): Clip[] {
  const out: Clip[] = [];
  for (const c of clips) {
    const end = c.start + c.duration;
    if (c.id === except || end <= from || c.start >= to) {
      out.push(c);
      continue;
    }
    // Der Fade-In gehört zum vorderen Rest, der Fade-Out zum hinteren
    if (c.start < from) out.push(withoutFade({ ...c, duration: from - c.start }, 'fadeOut'));
    if (end > to) {
      const cut = to - c.start;
      out.push(withoutFade({ ...c, id: c.start < from ? uid() : c.id, start: to, offset: c.offset + cut, duration: end - to }, 'fadeIn'));
    }
  }
  return out;
}

/** Mindestabstand zum Clip-Rand, damit beim Trennen keine winzigen Reste entstehen. */
const SPLIT_MARGIN = 0.005;

/** Findet den Clip, der an Position t getrennt werden kann. */
export function clipAt(clips: Clip[], t: number): Clip | undefined {
  return clips.find((c) => t > c.start + SPLIT_MARGIN && t < c.start + c.duration - SPLIT_MARGIN);
}

/**
 * Trennt einen Clip bei Timeline-Position t ("Separate").
 * Gibt [links, rechts] zurück; der linke Teil behält die id.
 */
export function splitClip(clip: Clip, t: number): [Clip, Clip] {
  const cut = t - clip.start;
  return [
    withoutFade({ ...clip, duration: cut }, 'fadeOut'),
    withoutFade({ ...clip, id: uid(), start: t, offset: clip.offset + cut, duration: clip.duration - cut }, 'fadeIn'),
  ];
}

/** Entfernt einen Fade, der nach einem Schnitt nicht mehr zu diesem Teil gehört. */
function withoutFade(c: Clip, side: 'fadeIn' | 'fadeOut'): Clip {
  delete c[side];
  delete c[side === 'fadeIn' ? 'fadeInShape' : 'fadeOutShape'];
  return c;
}

/**
 * Schneidet einen frisch aufgenommenen Take auf den Aufnahmebereich zu: vorne alles vor dem
 * Aufnahmestartpunkt (Vorzähler, Vorlauf), beim Punch-In hinten alles nach recordTo.
 */
export function trimTake(
  start: number,
  length: number,
  recordFrom: number,
  recordTo = Infinity,
): { start: number; offset: number; duration: number } {
  let offset = 0;
  if (start < recordFrom) {
    offset = recordFrom - start;
    start = recordFrom;
  }
  const duration = Math.min(length - offset, recordTo - start);
  return { start, offset, duration };
}

/** Obergrenze für "Repeat": schützt vor versehentlich riesigen Zahlen. */
export const MAX_REPEAT = 99;

/**
 * Abstand zwischen Original und Kopie beim Duplizieren: im Slip-Modus direkt hinter dem Clip
 * (wie "Duplicate" in Pro Tools), im Grid-Modus auf volle Rasterschritte aufgerundet, damit
 * Kopien eines Clips, der auf dem Raster liegt, wieder auf dem Raster landen.
 */
export function duplicateStep(duration: number, gridStep: number | null): number {
  if (!gridStep) return duration;
  return Math.max(1, Math.ceil(duration / gridStep - 1e-6)) * gridStep;
}

/**
 * Legt `times` Kopien eines Clips hintereinander ("Duplicate" bzw. "Repeat"). Was an dieser
 * Stelle auf der Spur lag, wird überschrieben (angeschnittene Clips gekürzt). Gibt die neue
 * Clip-Liste und die Kopien zurück; Fades und Clip-Gain wandern mit.
 */
export function duplicateClip(clips: Clip[], clip: Clip, times: number, step: number): { clips: Clip[]; copies: Clip[] } {
  const copies: Clip[] = [];
  let out = clips;
  for (let i = 1; i <= times; i++) {
    const copy: Clip = { ...clip, id: uid(), start: clip.start + i * step };
    out = replaceRange(out, copy.start, copy.start + copy.duration);
    out.push(copy);
    copies.push(copy);
  }
  return { clips: out, copies };
}
