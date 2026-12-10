// Spuren umsortieren (Ziehen am Spurkopf bzw. am Scribble-Strip), auch in Ordner hinein, aus
// Ordnern heraus und Ordner in Ordner. Reine Logik ohne DOM.
import { type Track, canNest, insideFolder, orderFolders } from './model';

/**
 * Wohin eine gezogene Spur fällt:
 *  - before: über die Spur id (sie kommt in denselben Ordner wie diese Spur)
 *  - inside: ans Ende des Ordners id
 *  - end:    ganz ans Ende, in keinen Ordner
 */
export type TrackDrop = { kind: 'before'; id: string } | { kind: 'inside'; id: string } | { kind: 'end' };

type OrderSource = Pick<Track, 'id' | 'kind' | 'folderId'>;

/** Die Spur samt allem, was in ihr liegt (ein Ordner zieht seinen Inhalt mit) */
export function dragBlock<T extends OrderSource>(tracks: readonly T[], id: string): T[] {
  const t = tracks.find((x) => x.id === id);
  if (!t) return [];
  return [t, ...tracks.filter((x) => insideFolder(tracks as unknown as Track[], x as unknown as Track, id))];
}

/** Ordner, in dem die Spur nach dem Ablegen liegt (null = keiner) */
export function dropParent(tracks: readonly OrderSource[], drop: TrackDrop): string | null {
  if (drop.kind === 'end') return null;
  if (drop.kind === 'inside') return drop.id;
  return tracks.find((x) => x.id === drop.id)?.folderId ?? null;
}

/**
 * Spur id verschieben. Liefert die neue Reihenfolge (die Spurobjekte bekommen dabei ihren neuen
 * folderId) oder null, wenn das Ablegen dort nicht geht oder sich nichts ändert: Ein Ordner kann
 * nicht in sich selbst, und mehr als MAX_NEST Ordner-Ebenen gibt es nicht.
 */
export function moveTrack<T extends OrderSource>(tracks: readonly T[], id: string, drop: TrackDrop): T[] | null {
  const t = tracks.find((x) => x.id === id);
  if (!t) return null;
  const block = dragBlock(tracks, id);
  if (drop.kind !== 'end' && block.some((x) => x.id === drop.id)) return null;
  const target = drop.kind === 'end' ? undefined : tracks.find((x) => x.id === drop.id);
  if (drop.kind !== 'end' && !target) return null;
  if (drop.kind === 'inside' && target!.kind !== 'folder') return null;
  const parent = dropParent(tracks, drop);
  if (!canNest(tracks, t, parent)) return null;
  const rest = tracks.filter((x) => !block.includes(x));
  let at: number;
  if (drop.kind === 'end') at = rest.length;
  else if (drop.kind === 'before') at = rest.indexOf(target!);
  else {
    // Hinter den bisherigen Inhalt des Ordners
    const inner = dragBlock(rest, target!.id);
    at = rest.indexOf(inner[inner.length - 1]) + 1;
  }
  const before = tracks.map((x) => `${x.id}:${x.folderId}`).join();
  const next = [...rest.slice(0, at), ...block, ...rest.slice(at)];
  const oldParent = t.folderId;
  t.folderId = parent;
  const out = orderFolders(next);
  if (out.map((x) => `${x.id}:${x.folderId}`).join() === before) {
    t.folderId = oldParent;
    return null;
  }
  return out;
}

/**
 * Ablageziel aus der Fingerposition in einer Liste untereinander (Edit-Fenster) bzw.
 * nebeneinander (Mixer). pos = Position in Zeilen bzw. Kanalzügen (2,5 = Mitte der dritten).
 * Auf der mittleren Hälfte eines Ordners landet die Spur darin, sonst in der Lücke davor bzw.
 * dahinter.
 */
export function dropAt(shown: readonly OrderSource[], pos: number): TrackDrop {
  if (!shown.length) return { kind: 'end' };
  const i = Math.max(0, Math.floor(pos));
  if (i >= shown.length) return { kind: 'end' };
  const frac = pos - i;
  const row = shown[i];
  if (row.kind === 'folder' && frac > 0.25 && frac < 0.75) return { kind: 'inside', id: row.id };
  if (frac < 0.5) return { kind: 'before', id: row.id };
  const next = shown[i + 1];
  return next ? { kind: 'before', id: next.id } : { kind: 'end' };
}

/** Ginge das Ablegen dort (ohne etwas zu verändern)? Für die Anzeige beim Ziehen. */
export function canDrop(tracks: readonly OrderSource[], id: string, drop: TrackDrop): boolean {
  return moveTrack(tracks.map((x) => ({ id: x.id, kind: x.kind, folderId: x.folderId })), id, drop) !== null;
}

/**
 * Warum das Ablegen dort nicht geht: 'self' = Ordner in sich selbst, 'deep' = zu tief verschachtelt.
 * null = geht (oder ändert nur nichts).
 */
export function dropProblem(tracks: readonly OrderSource[], id: string, drop: TrackDrop): 'self' | 'deep' | null {
  const t = tracks.find((x) => x.id === id);
  if (!t || t.kind !== 'folder') return null;
  const parent = dropParent(tracks, drop);
  if (parent === null) return null;
  if (parent === id || dragBlock(tracks, id).some((x) => x.id === parent)) {
    // Auf den eigenen Inhalt fallen lassen ändert nichts, ist aber auch kein Fehler
    return drop.kind === 'before' && drop.id === id ? null : 'self';
  }
  return canNest(tracks, t, parent) ? null : 'deep';
}

/**
 * Eine Stelle hoch (-1) oder runter (+1) innerhalb derselben Ebene (Spurmenü „Nach oben/unten“).
 * Die Spur bleibt in ihrem Ordner; ein Ordner nimmt seinen Inhalt mit. Ausgeblendete Spuren
 * zählen nicht als Nachbarn. null = es gibt in dieser Richtung keinen Platz mehr.
 */
export function stepDrop(tracks: readonly (OrderSource & { hidden?: boolean })[], id: string, dir: -1 | 1): TrackDrop | null {
  const t = tracks.find((x) => x.id === id);
  if (!t) return null;
  const parent = t.folderId ?? null;
  const siblings = tracks.filter((x) => (x.folderId ?? null) === parent && (!x.hidden || x.id === id));
  const i = siblings.indexOf(t);
  if (dir < 0) return i > 0 ? { kind: 'before', id: siblings[i - 1].id } : null;
  if (i >= siblings.length - 1) return null;
  const after = siblings[i + 2];
  if (after) return { kind: 'before', id: after.id };
  return parent === null ? { kind: 'end' } : { kind: 'inside', id: parent };
}
