// Abhörlogik (Mute/Solo) samt Ordnern. Ohne Abhängigkeiten, damit model.ts, aux.ts und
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

/** Irgendeine (aktive) Spur oder ein Ordner hat Solo */
export function soloActive(tracks: readonly MonitorSource[]): boolean {
  return tracks.some((x) => x.solo && !x.hidden);
}

/**
 * Wirkt Solo auf diese Spur? Wie in Pro Tools: Solo am Ordner gilt für alle Spuren darin, und
 * ein Ordner ist hörbar, sobald eine seiner Spuren Solo hat (sonst bliebe die Spur stumm).
 */
export function soloed(tracks: readonly MonitorSource[], t: MonitorSource): boolean {
  if (t.solo) return true;
  if (t.kind === 'folder') return tracks.some((m) => m.folderId === t.id && m.solo && !m.hidden);
  return !!folderOf(tracks, t)?.solo;
}

/**
 * Hörbar ohne Automation: nicht ausgeblendet, nicht stumm (auch nicht über den Ordner) und, wenn
 * irgendwo Solo gedrückt ist, selbst (oder über den Ordner) solo. mute = eigener Mute-Zustand,
 * falls die Mute-Automation ihn ersetzt.
 */
export function monitorAudible(tracks: readonly MonitorSource[], t: MonitorSource, mute = t.mute): boolean {
  if (t.hidden || mute) return false;
  const f = folderOf(tracks, t);
  if (f && (f.mute || f.hidden)) return false;
  return !soloActive(tracks) || soloed(tracks, t);
}
