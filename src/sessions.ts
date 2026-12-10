// Projektverwaltung: mehrere Sessions nebeneinander in IndexedDB.
// Hier nur die reine Logik (Übersicht, Namen, Sortierung, Aufräumen); Speichern in storage/db.ts,
// der Dialog in ui/sessions.ts.
import { type Project, clipBuffers, projectLength } from './model';

/** Eine Zeile im Session-Browser. */
export interface SessionInfo {
  id: string;
  name: string;
  /** Zuletzt gespeichert (ms seit 1970), 0 = unbekannt */
  savedAt: number;
  tracks: number;
  /** Länge bis zum Ende des letzten Clips in Sekunden */
  length: number;
  /** Speicherbedarf der Aufnahmen dieser Session in Byte (geteilte Aufnahmen zählen bei jeder Session mit) */
  bytes: number;
}

export type SessionSort = 'name' | 'savedAt' | 'tracks' | 'length' | 'bytes';

/** Alle Aufnahmen, auf die ein Clip der Session verweist. */
export function sessionAudioIds(p: Pick<Project, 'tracks'>): Set<string> {
  const ids = new Set<string>();
  for (const t of p.tracks ?? []) for (const c of t.clips ?? []) for (const id of clipBuffers(c)) ids.add(id);
  return ids;
}

export function summarize(p: Project, savedAt: number, audioBytes: (id: string) => number): SessionInfo {
  let bytes = 0;
  for (const id of sessionAudioIds(p)) bytes += audioBytes(id);
  return { id: p.id, name: p.name || 'Session', savedAt, tracks: p.tracks?.length ?? 0, length: projectLength(p), bytes };
}

/**
 * Aufnahmen, die beim Aufräumen bleiben müssen: alles, was irgendeine gespeicherte Session
 * benutzt (Duplikate teilen sich Aufnahmen), plus was die offene Session samt Undo-Ständen braucht.
 */
export function audioToKeep(stored: Iterable<Pick<Project, 'tracks'>>, extra: Iterable<string> = []): Set<string> {
  const keep = new Set(extra);
  for (const p of stored) for (const id of sessionAudioIds(p)) keep.add(id);
  return keep;
}

export function sortSessions(list: SessionInfo[], by: SessionSort, asc: boolean): SessionInfo[] {
  const dir = asc ? 1 : -1;
  return [...list].sort((a, b) => {
    const d = by === 'name' ? a.name.localeCompare(b.name, 'de', { numeric: true, sensitivity: 'base' }) : a[by] - b[by];
    return d * dir || b.savedAt - a.savedAt;
  });
}

/** Die zuletzt gespeicherte Session, optional ohne eine bestimmte. */
export function mostRecent(list: SessionInfo[], except?: string): SessionInfo | null {
  let best: SessionInfo | null = null;
  for (const s of list) if (s.id !== except && (!best || s.savedAt > best.savedAt)) best = s;
  return best;
}

export const MAX_NAME = 40;

/** Name, den es noch nicht gibt: "Song", "Song 2", "Song 3" … (ohne Groß/Klein-Unterschied). */
export function uniqueName(name: string, taken: Iterable<string>): string {
  const base = (name.trim() || 'Session').slice(0, MAX_NAME);
  const used = new Set([...taken].map((n) => n.trim().toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  const stem = base.replace(/ \d+$/, '');
  for (let i = 2; ; i++) {
    const suffix = ` ${i}`;
    const cand = stem.slice(0, MAX_NAME - suffix.length) + suffix;
    if (!used.has(cand.toLowerCase())) return cand;
  }
}

/** Vorschlag für "Speichern unter" / "Duplizieren": "Song Kopie", "Song Kopie 2" … */
export function copyName(name: string, taken: Iterable<string>): string {
  const stem = name.replace(/ Kopie( \d+)?$/, '');
  return uniqueName(`${stem.slice(0, MAX_NAME - 6)} Kopie`, taken);
}

/** Datum wie im Pro-Tools-Dialog, kurz: "Heute 19:40", "Gestern 08:15", "09.12.26". */
export function formatSaved(ms: number, now = Date.now()): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const time = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date(now)) - day(d)) / 86400000);
  if (diff === 0) return `Heute ${time}`;
  if (diff === 1) return `Gestern ${time}`;
  return `${d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' })} ${time}`;
}

/** Länge als m:ss */
export function formatLength(sec: number): string {
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
