// Clip-Fades, Crossfades und Clip-Gain: reine Rechenlogik ohne DOM und Audio, damit Wiedergabe,
// Export und Edit-Fenster dieselben Kurven benutzen und sich das Ganze einfach testen lässt.
import type { Clip } from './model';

/**
 * Fade-Kurven wie im Fade-Dialog von Pro Tools:
 * - lin: lineare Rampe (Crossfade mit gleicher Summenspannung, "Equal Gain")
 * - eqp: Equal Power, gleichbleibende Lautheit im Crossfade
 * - s:   S-Kurve, sanfter Ein- und Ausstieg
 */
export type FadeShape = 'lin' | 'eqp' | 's';

export const FADE_SHAPES: readonly FadeShape[] = ['lin', 'eqp', 's'];
export const FADE_LABELS: Record<FadeShape, string> = { lin: 'LIN', eqp: 'EQ PWR', s: 'S-CRV' };

/** Standardkurve für einfache Fades und für Crossfades */
export const DEFAULT_FADE: FadeShape = 'lin';
export const DEFAULT_XFADE: FadeShape = 'eqp';

/** Clip-Gain-Bereich in dB (Pro Tools: Clip Gain Line) */
export const CLIP_GAIN_MIN = -36;
export const CLIP_GAIN_MAX = 12;

/** Kürzester sinnvoller Fade (s); kürzer gilt als "kein Fade" */
export const MIN_FADE = 0.002;

/** Zwei Clips gelten als aneinanderstoßend, wenn die Lücke kleiner ist (s). */
const TOUCH = 0.002;

/** Verstärkung der Kurve bei x ∈ [0, 1] für einen Fade-In (0 → 1). Fade-Out = Kurve(1 - x). */
export function fadeCurve(shape: FadeShape, x: number): number {
  const v = Math.min(1, Math.max(0, x));
  if (shape === 'eqp') return Math.sin((v * Math.PI) / 2);
  if (shape === 's') return 0.5 - 0.5 * Math.cos(v * Math.PI);
  return v;
}

export function isFadeShape(v: unknown): v is FadeShape {
  return typeof v === 'string' && (FADE_SHAPES as readonly string[]).includes(v);
}

export function nextShape(s: FadeShape): FadeShape {
  return FADE_SHAPES[(FADE_SHAPES.indexOf(s) + 1) % FADE_SHAPES.length];
}

export function clampGainDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.round(Math.min(CLIP_GAIN_MAX, Math.max(CLIP_GAIN_MIN, db)) * 10) / 10;
}

export function clipGainDb(c: Clip): number {
  return c.gainDb ?? 0;
}

/** Wirksame Fades eines Clips (Längen in s, Clip-lokal). */
export interface Fades {
  fadeIn: number;
  fadeOut: number;
  inShape: FadeShape;
  outShape: FadeShape;
}

/** Fades eines Clips, so begrenzt, dass Fade-In und Fade-Out zusammen in den Clip passen. */
export function clipFades(c: Clip): Fades {
  return fitFades({
    fadeIn: c.fadeIn ?? 0,
    fadeOut: c.fadeOut ?? 0,
    inShape: c.fadeInShape ?? DEFAULT_FADE,
    outShape: c.fadeOutShape ?? DEFAULT_FADE,
  }, c.duration);
}

function fitFades(f: Fades, duration: number): Fades {
  let fi = Math.max(0, f.fadeIn), fo = Math.max(0, f.fadeOut);
  if (fi < MIN_FADE) fi = 0;
  if (fo < MIN_FADE) fo = 0;
  const sum = fi + fo;
  if (sum > duration && sum > 0) {
    const k = Math.max(0, duration) / sum;
    fi *= k;
    fo *= k;
  }
  return { ...f, fadeIn: fi, fadeOut: fo };
}

/**
 * Wirksame Fades aller Clips einer Spur. Überlappen sich zwei Clips, ist der Überlappungsbereich
 * ein Crossfade: Der frühere Clip blendet dort mindestens über die ganze Überlappung aus, der
 * spätere ein (automatischer Crossfade, auch wenn die Fades selbst kürzer eingestellt sind).
 */
export function trackFades(clips: readonly Clip[]): Map<string, Fades> {
  const out = new Map<string, Fades>();
  for (const c of clips) out.set(c.id, clipFades(c));
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const aEnd = a.start + a.duration;
    for (let j = i + 1; j < sorted.length && sorted[j].start < aEnd; j++) {
      const b = sorted[j];
      const bEnd = b.start + b.duration;
      // Ein vollständig verdeckter Clip ist kein Crossfade
      if (bEnd <= aEnd) continue;
      const ov = aEnd - b.start;
      if (ov < MIN_FADE) continue;
      const fa = out.get(a.id)!, fb = out.get(b.id)!;
      if (fa.fadeOut < ov) {
        fa.fadeOut = ov;
        fa.outShape = b.fadeInShape ?? DEFAULT_XFADE;
      }
      if (fb.fadeIn < ov) {
        fb.fadeIn = ov;
        fb.inShape = b.fadeInShape ?? DEFAULT_XFADE;
      }
    }
  }
  for (const c of clips) out.set(c.id, fitFades(out.get(c.id)!, c.duration));
  return out;
}

/** Hüllkurve (nur Fades, ohne Clip-Gain) an Clip-lokaler Zeit t. */
export function fadeGainAt(f: Fades, duration: number, t: number): number {
  let g = 1;
  if (f.fadeIn > 0 && t < f.fadeIn) g *= fadeCurve(f.inShape, t / f.fadeIn);
  const fo0 = duration - f.fadeOut;
  if (f.fadeOut > 0 && t > fo0) g *= fadeCurve(f.outShape, (duration - t) / f.fadeOut);
  return g;
}

/** Ein Abschnitt der Fade-Hüllkurve, wie ihn AudioParam.setValueCurveAtTime braucht. */
export interface CurveStep {
  /** Start relativ zum Fensteranfang (s) */
  at: number;
  /** Dauer (s) */
  dur: number;
  values: Float32Array;
}

/** Stützstellen pro Sekunde, begrenzt auf [8, 512] pro Fade (dazwischen interpoliert Web Audio linear). */
const POINTS_PER_SEC = 400;

/**
 * Plant die Fade-Hüllkurve für ein Wiedergabefenster [skip, skip + dur) in Clip-lokaler Zeit.
 * Liefert den Anfangswert und die Kurvenstücke für Fade-In und Fade-Out. Die Stücke überlappen
 * sich nie, damit setValueCurveAtTime nicht mit anderen Ereignissen kollidiert.
 */
export function fadeEnvelope(f: Fades, duration: number, skip: number, dur: number): { initial: number; steps: CurveStep[] } {
  const steps: CurveStep[] = [];
  const end = skip + dur;
  const seg = (from: number, to: number) => {
    const a = Math.max(from, skip), b = Math.min(to, end);
    if (b - a < 1e-4) return;
    const n = Math.max(8, Math.min(512, Math.ceil((b - a) * POINTS_PER_SEC)));
    const values = new Float32Array(n);
    for (let i = 0; i < n; i++) values[i] = fadeGainAt(f, duration, a + ((b - a) * i) / (n - 1));
    steps.push({ at: a - skip, dur: b - a, values });
  };
  if (f.fadeIn > 0) seg(0, f.fadeIn);
  if (f.fadeOut > 0) seg(Math.max(f.fadeIn, duration - f.fadeOut), duration);
  return { initial: fadeGainAt(f, duration, skip), steps };
}

/** Clip, der auf der Spur direkt vor (side = 'in') bzw. hinter (side = 'out') c liegt und ihn berührt oder überlappt. */
export function neighbor(clips: readonly Clip[], c: Clip, side: 'in' | 'out'): Clip | undefined {
  const end = c.start + c.duration;
  let best: Clip | undefined;
  for (const o of clips) {
    if (o === c) continue;
    const oEnd = o.start + o.duration;
    if (side === 'out') {
      if (o.start > c.start && o.start <= end + TOUCH && oEnd > end && (!best || o.start < best.start)) best = o;
    } else if (oEnd < end && oEnd >= c.start - TOUCH && o.start < c.start && (!best || oEnd > best.start + best.duration)) {
      best = o;
    }
  }
  return best;
}

/**
 * Setzt einen Crossfade der Länge len zwischen a (früher) und b (später), zentriert auf die
 * Schnittstelle wie in Pro Tools. Dafür wird a nach hinten und b nach vorne in ihr noch
 * vorhandenes Audiomaterial verlängert ("Handles"). Fehlt Material auf einer Seite, rutscht der
 * Crossfade zur anderen. aMax = Länge des Audiobuffers von a in s. len = 0 entfernt ihn.
 * Gibt die tatsächliche Länge zurück.
 */
export function setCrossfade(a: Clip, b: Clip, len: number, aMax: number, shape?: FadeShape): number {
  const aEnd = a.start + a.duration;
  // Schnittstelle: Mitte der bisherigen Überlappung bzw. die Stoßkante
  const cut = (aEnd + b.start) / 2;
  const aLen = cut - a.start, bLen = b.start + b.duration - cut;
  // a darf nach hinten nur so weit, wie Material da ist und b nicht ganz verdeckt wird, b entsprechend nach vorne
  const maxAfter = Math.max(0, Math.min(aMax - a.offset - aLen, bLen * 0.9 - (b.fadeOut ?? 0)));
  const maxBefore = Math.max(0, Math.min(b.offset + (cut - b.start), aLen * 0.9 - (a.fadeIn ?? 0)));
  const want = Math.max(0, len);
  // Fehlt Material auf einer Seite, rutscht der Crossfade zur anderen
  let after = Math.min(want / 2, maxAfter);
  const before = Math.min(want - after, maxBefore);
  after = Math.min(want - before, maxAfter);
  const total = after + before;
  if (total < MIN_FADE) {
    // Kein Material für einen Crossfade: zurück auf die Stoßkante
    a.duration = cut - a.start;
    b.offset += cut - b.start;
    b.duration = b.start + b.duration - cut;
    b.start = cut;
    a.fadeOut = 0;
    b.fadeIn = 0;
    return 0;
  }
  const bEnd = b.start + b.duration;
  a.duration = cut + after - a.start;
  const newStart = cut - before;
  b.offset += newStart - b.start;
  b.start = newStart;
  b.duration = bEnd - newStart;
  a.fadeOut = total;
  b.fadeIn = total;
  const s = shape ?? b.fadeInShape ?? DEFAULT_XFADE;
  a.fadeOutShape = s;
  b.fadeInShape = s;
  return total;
}

/**
 * Wie lang ein Crossfade zwischen a und b höchstens werden kann (0 = kein Material dafür):
 * a braucht Material hinter seinem Ende oder b welches vor seinem Anfang. Typisch 0 bei
 * Loops, die per DUP ohne Überhang direkt aneinandergesetzt wurden.
 */
export function crossfadeRoom(a: Clip, b: Clip, aMax: number): number {
  return setCrossfade({ ...a }, { ...b }, Infinity, aMax);
}

/** Länge der Überlappung zweier Clips (0, wenn sie sich nicht überlappen). */
export function overlap(a: Clip, b: Clip): number {
  return Math.max(0, Math.min(a.start + a.duration, b.start + b.duration) - Math.max(a.start, b.start));
}

/** Liest Fade- und Gain-Felder eines gespeicherten Clips ein und wirft ungültige Werte weg. */
export function normalizeClipFades(c: Clip): Clip {
  const out: Clip = { ...c };
  const len = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= MIN_FADE ? Math.min(v, c.duration) : undefined);
  out.fadeIn = len(c.fadeIn);
  out.fadeOut = len(c.fadeOut);
  out.fadeInShape = isFadeShape(c.fadeInShape) ? c.fadeInShape : undefined;
  out.fadeOutShape = isFadeShape(c.fadeOutShape) ? c.fadeOutShape : undefined;
  out.gainDb = typeof c.gainDb === 'number' && c.gainDb !== 0 ? clampGainDb(c.gainDb) : undefined;
  for (const k of ['fadeIn', 'fadeOut', 'fadeInShape', 'fadeOutShape', 'gainDb'] as const) if (out[k] === undefined) delete out[k];
  return out;
}
