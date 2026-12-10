// Undo/Redo. Die History kennt keine einzelnen Aktionen, sondern merkt sich nach jeder Änderung
// einen Schnappschuss des Session-Modells (reines JSON, wenige kB). Neue Parameter, Effekte oder
// Sends sind damit automatisch abgedeckt. Audiodaten stecken nicht darin: Clips verweisen per
// bufferId, die History hält nur fest, welche Aufnahmen sie noch braucht.
import { type Project, type Track, clipBuffers, normalizeProject } from './model';

/** Schritte, die sich zurücknehmen lassen (wie "Levels of Undo" in Pro Tools). */
export const UNDO_LIMIT = 64;

// Abhör- und Transportschalter gehören nicht zur Bearbeitung: Undo lässt sie, wie sie sind
// (auch in Pro Tools sind Solo, Record Enable und Transport-Einstellungen nicht rücknehmbar).
// Der Rasterwert ist eine Ansichts-/Werkzeugeinstellung und gehört ebenfalls nicht dazu.
const LIVE_PROJECT: readonly (keyof Project)[] = ['metronome', 'countIn', 'loopOn', 'punch', 'latencyMs', 'gridValue'];
// Auf- und Zuklappen eines Ordners ist ebenfalls nur Ansicht.
const LIVE_TRACK: readonly (keyof Track)[] = ['solo', 'armed', 'collapsed'];

// JSON kennt kein -Infinity (Fader ganz unten), darum als markierter String
const NUM = '\u0000n:';

function encode(p: Project): string {
  const lean = {
    ...p,
    tracks: p.tracks.map((t) => {
      const c: Partial<Track> = { ...t };
      for (const k of LIVE_TRACK) delete c[k];
      return c;
    }),
  } as Partial<Project>;
  for (const k of LIVE_PROJECT) delete lean[k];
  return JSON.stringify(lean, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? NUM + v : v));
}

function decode(json: string): Project {
  return JSON.parse(json, (_k, v) => (typeof v === 'string' && v.startsWith(NUM) ? Number(v.slice(NUM.length)) : v));
}

function bufferIds(p: Project): Set<string> {
  const ids = new Set<string>();
  for (const t of p.tracks) for (const c of t.clips) for (const id of clipBuffers(c)) ids.add(id);
  return ids;
}

interface Snapshot {
  json: string;
  /** Aufnahmen, auf die dieser Stand verweist */
  ids: Set<string>;
}

function take(p: Project): Snapshot {
  return { json: encode(p), ids: bufferIds(p) };
}

/** Schnappschuss wiederherstellen; die Live-Schalter kommen aus dem aktuellen Stand. */
function restore(snap: Snapshot, live: Project): Project {
  const p = decode(snap.json);
  const out = p as unknown as Record<string, unknown>;
  for (const k of LIVE_PROJECT) out[k] = live[k];
  const byId = new Map(live.tracks.map((t) => [t.id, t]));
  for (const t of p.tracks) {
    const cur = byId.get(t.id);
    t.solo = cur?.solo ?? false;
    t.armed = cur?.armed ?? false;
    t.collapsed = cur?.collapsed ?? false;
  }
  return normalizeProject(p);
}

export class History {
  private past: Snapshot[] = [];
  private future: Snapshot[] = [];
  private current: Snapshot;

  constructor(project: Project, private limit = UNDO_LIMIT) {
    this.current = take(project);
  }

  /** Neue Session geladen: alles vergessen. */
  reset(project: Project): void {
    this.past = [];
    this.future = [];
    this.current = take(project);
  }

  /**
   * Aktuellen Stand festhalten. Hat sich seit dem letzten Mal etwas geändert, entsteht ein
   * Undo-Schritt und die Redo-Liste verfällt. Gibt zurück, ob ein Schritt entstanden ist.
   */
  commit(project: Project): boolean {
    const json = encode(project);
    if (json === this.current.json) return false;
    this.past.push(this.current);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
    this.current = { json, ids: bufferIds(project) };
    return true;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Einen Schritt zurück. `live` ist die aktuelle Session (für die Live-Schalter). */
  undo(live: Project): Project | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(this.current);
    this.current = prev;
    return restore(prev, live);
  }

  redo(live: Project): Project | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(this.current);
    this.current = next;
    return restore(next, live);
  }

  /** Alle Aufnahmen, die irgendein Undo- oder Redo-Stand noch braucht. */
  bufferIds(): Set<string> {
    const ids = new Set(this.current.ids);
    for (const s of this.past) for (const id of s.ids) ids.add(id);
    for (const s of this.future) for (const id of s.ids) ids.add(id);
    return ids;
  }
}
