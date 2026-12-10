// Abhörlogik (Mute/Solo) samt Ordnern. Ohne Abhängigkeiten, damit model.ts, auxsend.ts und
// automation.ts sie gemeinsam nutzen können.

/** Was die Abhörlogik (Mute/Solo samt Ordnern) von einer Spur wissen muss */
export interface MonitorSource {
  id?: string;
  mute: boolean;
  solo: boolean;
  hidden?: boolean;
  kind?: 'audio' | 'folder';
  folderId?: string | null;
}

/** Ordner, in dem die Spur liegt (sofern es ihn gibt) */
export function folderOf<T extends MonitorSource>(tracks: readonly T[], t: MonitorSource): T | undefined {
  if (!t.folderId) return undefined;
  return tracks.find((x) => x.id === t.folderId && x.kind === 'folder');
}

/** Höchstens so tief wird nach oben gesucht (Schutz gegen kaputte, zirkuläre Verweise) */
const MAX_CHAIN = 16;

/** Alle Ordner, in denen die Spur liegt, vom direkten Ordner nach außen (Ordner in Ordnern). */
export function ancestors<T extends MonitorSource>(tracks: readonly T[], t: MonitorSource): T[] {
  const out: T[] = [];
  let cur: MonitorSource = t;
  for (let i = 0; i < MAX_CHAIN; i++) {
    const f = folderOf(tracks, cur);
    if (!f || f === t || out.includes(f)) break;
    out.push(f);
    cur = f;
  }
  return out;
}

/** Liegt x (auch über mehrere Ebenen) im Ordner folderId? */
export function insideFolder(tracks: readonly MonitorSource[], x: MonitorSource, folderId: string): boolean {
  return ancestors(tracks, x).some((f) => f.id === folderId);
}

/** Irgendeine (aktive) Spur oder ein Ordner hat Solo */
export function soloActive(tracks: readonly MonitorSource[]): boolean {
  return tracks.some((x) => x.solo && !x.hidden);
}

/**
 * Wirkt Solo auf diese Spur? Wie in Pro Tools: Solo am Ordner gilt für alle Spuren darin (auch in
 * Unterordnern), und ein Ordner ist hörbar, sobald eine seiner Spuren Solo hat (sonst bliebe die Spur stumm).
 */
export function soloed(tracks: readonly MonitorSource[], t: MonitorSource): boolean {
  if (t.solo) return true;
  if (ancestors(tracks, t).some((f) => f.solo)) return true;
  if (t.kind === 'folder' && t.id) {
    const id = t.id;
    return tracks.some((m) => m.solo && !m.hidden && insideFolder(tracks, m, id));
  }
  return false;
}

/**
 * Hörbar ohne Automation: nicht ausgeblendet, nicht stumm (auch nicht über den Ordner) und, wenn
 * irgendwo Solo gedrückt ist, selbst (oder über den Ordner) solo. mute = eigener Mute-Zustand,
 * falls die Mute-Automation ihn ersetzt.
 */
export function monitorAudible(tracks: readonly MonitorSource[], t: MonitorSource, mute = t.mute): boolean {
  if (t.hidden || mute) return false;
  if (ancestors(tracks, t).some((f) => f.mute || f.hidden)) return false;
  return !soloActive(tracks) || soloed(tracks, t);
}
