// Mix/Edit-Gruppen wie in Pro Tools: Spuren einer Gruppe bewegen sich gemeinsam.
//
//  - Mix:  Fader (relativ, die Abstände bleiben), Mute und Solo
//  - Edit: Clips wählen, verschieben, trennen, duplizieren und löschen über alle Spuren der Gruppe
//
// Jede Spur gehört höchstens einer Gruppe an (track.groupId). Eine Gruppe lässt sich vorübergehend
// abschalten (on = false), dann wirkt jede Spur wieder für sich. Reine Logik ohne DOM.
import { faderDbToPos, faderPosToDb } from './fader';
import type { Clip, Track } from './model';

export interface TrackGroup {
  id: string;
  name: string;
  /** Aktiv: verlinkt. Aus = Gruppe bleibt bestehen, wirkt aber nicht (wie das Abschalten in der Gruppenliste). */
  on: boolean;
  /** Fader, Mute und Solo gemeinsam */
  mix: boolean;
  /** Clip-Bearbeitung gemeinsam */
  edit: boolean;
}

/** Wie in Pro Tools a bis z */
export const MAX_GROUPS = 26;

export const GROUP_PRESETS = ['DRUMS', 'GTR', 'VOX', 'BGV', 'KEYS', 'BASS', 'STRINGS', 'HORNS'] as const;

export function groupLetter(groups: readonly Pick<TrackGroup, 'id'>[], id: string | null): string {
  const i = groups.findIndex((g) => g.id === id);
  return i < 0 ? '' : String.fromCharCode(97 + i);
}

export function normalizeGroups(raw: unknown): TrackGroup[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: TrackGroup[] = [];
  for (const x of list as Partial<TrackGroup>[]) {
    if (!x || typeof x !== 'object' || typeof x.id !== 'string' || out.some((g) => g.id === x.id)) continue;
    out.push({
      id: x.id,
      name: typeof x.name === 'string' && x.name.trim() ? x.name.slice(0, 12) : `GRUPPE ${out.length + 1}`,
      on: x.on !== false,
      mix: x.mix !== false,
      edit: x.edit !== false,
    });
    if (out.length >= MAX_GROUPS) break;
  }
  return out;
}

type GroupSource = Pick<Track, 'id' | 'groupId' | 'hidden'>;

/**
 * Spuren, die mit `t` verlinkt sind (ohne t selbst), für Mix- oder Edit-Befehle. Leer, wenn die
 * Spur in keiner aktiven Gruppe dieser Art ist. Ausgeblendete (inaktive) Spuren machen nicht mit.
 */
export function linkedTracks<T extends GroupSource>(tracks: readonly T[], groups: readonly TrackGroup[], t: GroupSource, kind: 'mix' | 'edit'): T[] {
  const g = groups.find((x) => x.id === t.groupId);
  if (!g || !g.on || !g[kind] || t.hidden) return [];
  return tracks.filter((x) => x.id !== t.id && x.groupId === g.id && !x.hidden);
}

/**
 * Relative Faderbewegung: alle Fader einer Gruppe wandern um denselben Weg wie der angefasste
 * (gerechnet in Faderstellung, so bleibt es auch unten an der Skala gleichmäßig). Gerechnet wird
 * ab dem Stand beim Anfassen (base): Stößt ein Fader an, kommen die Abstände beim Zurückziehen wieder.
 */
export function relativeDb(base: number, leaderBase: number, leaderNow: number): number {
  const pos = faderDbToPos(base) + faderDbToPos(leaderNow) - faderDbToPos(leaderBase);
  return faderPosToDb(Math.min(1, Math.max(0, pos)));
}

/** Clips, die sich mit dem Bereich [start, end) überschneiden */
export function clipsInRange(clips: readonly Clip[], start: number, end: number): Clip[] {
  return clips.filter((c) => c.start < end - 1e-4 && c.start + c.duration > start + 1e-4);
}

/** So weit (s) darf die Kante eines Clips auf einer verlinkten Spur höchstens danebenliegen */
export const EDGE_TOL = 1;

/**
 * Edit-Gruppe bei Fades: der Clip einer verlinkten Spur, dessen Anfang (side 'in') bzw. Ende
 * ('out') der Kante edge am nächsten liegt, höchstens tol entfernt (und nie mehr als die halbe
 * Länge des Clips, sonst wäre es die falsche Kante). Mehrspurig aufgenommene und gemeinsam
 * geschnittene Clips (Drums) liegen ohnehin auf denselben Kanten.
 */
export function edgePartner(clips: readonly Clip[], edge: number, side: 'in' | 'out', tol = EDGE_TOL): Clip | undefined {
  let best: Clip | undefined;
  let bestD = Infinity;
  for (const c of clips) {
    const at = side === 'in' ? c.start : c.start + c.duration;
    const d = Math.abs(at - edge);
    if (d <= tol && d <= c.duration / 2 && d < bestD) {
      best = c;
      bestD = d;
    }
  }
  return best;
}
