// Minimaler IndexedDB-Wrapper: Sessions (JSON) in 'projects', Audiodaten in 'audio'.
// Mehrere Sessions können dieselben Aufnahmen benutzen (Duplikate), darum wird Audio nur
// gelöscht, wenn keine gespeicherte Session mehr darauf verweist (pruneAudio).
import type { Project } from '../model';
import type { AudioData } from './backup';
import { type Packed24, pack24, unpack24 } from './pcm24';
import { type Peaks, cachedPeaks, computePeaks, setPeaks } from '../audio/peaks';
import { type SessionInfo, audioToKeep, mostRecent, summarize } from '../sessions';

const DB_NAME = 'fastdaw';
// v2: Store 'peaks' für die vorberechneten Wellenformen
// v3: mehrere Sessions: 'audioInfo' (Größe je Aufnahme für den Session-Browser), savedAt je Session
// v4: Store 'takes' sichert die laufende Aufnahme (Wiederherstellung nach Absturz)
const DB_VERSION = 4;

/**
 * So liegt Audio in IndexedDB: neu als 24 Bit (pcm24.ts), ältere Einträge als Float32 (AudioData).
 * Beim Lesen wird beides zu AudioData.
 */
interface PackedAudio {
  id: string;
  sampleRate: number;
  format: 'i24';
  channels24: Packed24[];
}
type StoredAudio = AudioData | PackedAudio;

function isPacked(a: StoredAudio): a is PackedAudio {
  return (a as PackedAudio).format === 'i24';
}

function packAudio(a: AudioData): PackedAudio {
  return { id: a.id, sampleRate: a.sampleRate, format: 'i24', channels24: a.channels.map(pack24) };
}

function unpackAudio(a: StoredAudio): AudioData {
  return isPacked(a) ? { id: a.id, sampleRate: a.sampleRate, channels: a.channels24.map(unpack24) } : a;
}
/** So liegt eine Session in IndexedDB: das Projekt plus Zeitpunkt der letzten Speicherung. */
type StoredProject = Project & { savedAt?: number };
interface AudioInfo {
  bytes: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function audioBytes(a: StoredAudio): number {
  return isPacked(a) ? a.channels24.reduce((n, ch) => n + ch.bytes.length, 0) : a.channels.reduce((n, ch) => n + ch.length * 4, 0);
}

function open(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = req.result;
        const tx = req.transaction!;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        if (!db.objectStoreNames.contains('peaks')) db.createObjectStore('peaks');
        if (!db.objectStoreNames.contains('audioInfo')) db.createObjectStore('audioInfo');
        if (!db.objectStoreNames.contains('takes')) db.createObjectStore('takes');
        if (e.oldVersion > 0 && e.oldVersion < 3) migrateV3(tx);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

/**
 * Bisher gab es genau eine Session. Sie bleibt, wie sie ist, und bekommt nur einen
 * Speicherzeitpunkt; für alle vorhandenen Aufnahmen wird die Größe nachgetragen.
 */
function migrateV3(tx: IDBTransaction): void {
  const now = Date.now();
  const projects = tx.objectStore('projects');
  projects.openCursor().onsuccess = (ev) => {
    const cur = (ev.target as IDBRequest<IDBCursorWithValue | null>).result;
    if (!cur) return;
    const p = cur.value as StoredProject;
    if (!p.savedAt) cur.update({ ...p, savedAt: now });
    cur.continue();
  };
  const info = tx.objectStore('audioInfo');
  tx.objectStore('audio').openCursor().onsuccess = (ev) => {
    const cur = (ev.target as IDBRequest<IDBCursorWithValue | null>).result;
    if (!cur) return;
    const a = cur.value as StoredAudio;
    info.put({ bytes: audioBytes(a) } satisfies AudioInfo, a.id);
    cur.continue();
  };
}

/** Nur für Tests: nächste Verbindung neu öffnen (z. B. nach Austausch von indexedDB). */
export function resetConnection(): void {
  void dbPromise?.then((db) => db.close());
  dbPromise = null;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name: string, mode: IDBTransactionMode = 'readonly'): Promise<IDBObjectStore> {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

function toJson(p: Project): Project {
  // JSON-Roundtrip, damit -Infinity (Fader ganz unten) sauber gespeichert wird
  return JSON.parse(JSON.stringify(p, (_k, v) => (v === -Infinity ? -999 : v)));
}

function fromStored(p: StoredProject): Project {
  const project: StoredProject = { ...p };
  delete project.savedAt;
  return project;
}

/** Speichert eine Session und merkt sie als zuletzt offene vor (Start öffnet sie wieder). */
export async function saveProject(p: Project, opts: { savedAt?: number; makeLast?: boolean } = {}): Promise<void> {
  const data: StoredProject = { ...toJson(p), savedAt: opts.savedAt ?? Date.now() };
  await wrap((await store('projects', 'readwrite')).put(data));
  if (opts.makeLast !== false) await setLastProject(p.id);
}

export async function setLastProject(id: string): Promise<void> {
  await wrap((await store('meta', 'readwrite')).put(id, 'lastProject'));
}

export async function loadProject(id: string): Promise<Project | null> {
  const p = (await wrap((await store('projects')).get(id))) as StoredProject | undefined;
  return p ? fromStored(p) : null;
}

export async function hasProject(id: string): Promise<boolean> {
  return (await wrap((await store('projects')).count(id))) > 0;
}

/** Die zuletzt offene Session; fehlt sie (gelöscht), die zuletzt gespeicherte. */
export async function loadLastProject(): Promise<Project | null> {
  const id = (await wrap((await store('meta')).get('lastProject'))) as string | undefined;
  if (id) {
    const p = await loadProject(id);
    if (p) return p;
  }
  const recent = mostRecent(await listSessions());
  return recent ? loadProject(recent.id) : null;
}

async function allProjects(): Promise<StoredProject[]> {
  return (await wrap((await store('projects')).getAll())) as StoredProject[];
}

/** Übersicht aller Sessions für den Session-Browser (ohne Audio zu laden). */
export async function listSessions(): Promise<SessionInfo[]> {
  const projects = await allProjects();
  const s = await store('audioInfo');
  const [keys, values] = await Promise.all([wrap(s.getAllKeys()), wrap(s.getAll())]);
  const sizes = new Map<string, number>();
  keys.forEach((k, i) => sizes.set(k as string, (values[i] as AudioInfo).bytes));
  return projects.map((p) => summarize(p, p.savedAt ?? 0, (id) => sizes.get(id) ?? 0));
}

/** Benennt eine gespeicherte (nicht geöffnete) Session um, ohne ihr Speicherdatum zu ändern. */
export async function renameProject(id: string, name: string): Promise<void> {
  const s = await store('projects', 'readwrite');
  const p = (await wrap(s.get(id))) as StoredProject | undefined;
  if (!p) return;
  await wrap(s.put({ ...p, name }));
}

export async function deleteProject(id: string): Promise<void> {
  await wrap((await store('projects', 'readwrite')).delete(id));
}

export async function saveAudio(id: string, buffer: AudioBuffer): Promise<void> {
  const channels: Float32Array[] = [];
  // Ohne Kopie: saveAudioData packt ohnehin in eigene 24-Bit-Puffer
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  await saveAudioData({ id, sampleRate: buffer.sampleRate, channels });
}

/** Speichert Audio und gleich die Wellenform dazu, damit sie beim nächsten Start nicht neu berechnet werden muss. */
export async function saveAudioData(data: AudioData): Promise<void> {
  const packed = packAudio(data);
  await wrap((await store('audio', 'readwrite')).put(packed));
  await wrap((await store('audioInfo', 'readwrite')).put({ bytes: audioBytes(packed) } satisfies AudioInfo, data.id));
  const peaks = cachedPeaks(data.id) ?? computePeaks(data.channels, data.sampleRate);
  setPeaks(data.id, peaks);
  await wrap((await store('peaks', 'readwrite')).put(peaks, data.id));
}

/** Lädt die gespeicherte Wellenform in den Cache; fehlt sie (ältere Sessions), wird sie berechnet und nachgetragen. */
async function loadPeaks(data: AudioData): Promise<void> {
  if (cachedPeaks(data.id)) return;
  let peaks = (await wrap((await store('peaks')).get(data.id))) as Peaks | undefined;
  if (!peaks) {
    peaks = computePeaks(data.channels, data.sampleRate);
    await wrap((await store('peaks', 'readwrite')).put(peaks, data.id));
  }
  setPeaks(data.id, peaks);
}

export async function loadAudio(id: string): Promise<AudioBuffer | null> {
  const stored = (await wrap((await store('audio')).get(id))) as StoredAudio | undefined;
  if (!stored) return null;
  const data = unpackAudio(stored);
  await loadPeaks(data);
  return toAudioBuffer(data);
}

export function toAudioBuffer(data: AudioData): AudioBuffer {
  const buf = new AudioBuffer({
    length: data.channels[0].length,
    numberOfChannels: data.channels.length,
    sampleRate: data.sampleRate,
  });
  // copyToChannel kopiert ohnehin, ein zusätzliches new Float32Array wäre eine zweite Kopie
  data.channels.forEach((ch, i) => buf.copyToChannel(ch as Float32Array<ArrayBuffer>, i));
  return buf;
}

/**
 * Löscht Audiodaten, die keine gespeicherte Session mehr benutzt. keep: was die offene Session
 * zusätzlich braucht (ungespeicherte Clips, Undo-Stände).
 */
export async function pruneAudio(keep: Iterable<string> = []): Promise<void> {
  const all = audioToKeep(await allProjects(), keep);
  for (const name of ['audio', 'peaks', 'audioInfo']) {
    const s = await store(name, 'readwrite');
    const keys = (await wrap(s.getAllKeys())) as string[];
    const s2 = await store(name, 'readwrite');
    await Promise.all(keys.filter((k) => !all.has(k)).map((k) => wrap(s2.delete(k))));
  }
}

// ---------- Sicherung der laufenden Aufnahme ----------
// Schlüssel 'info' = TakeInfo, Zahlen 0, 1, 2 … = Blöcke (je Kanal ein Float32Array) in Reihenfolge.

export interface TakeInfo {
  sessionId: string;
  trackId: string;
  trackName: string;
  /** Timeline-Position des ersten Samples (latenzkorrigiert); null, solange unbekannt */
  start: number | null;
  recordFrom: number;
  recordTo: number | null;
  sampleRate: number;
  channels: number;
  /** Date.now() beim Start */
  startedAt: number;
  /** Loop-Aufnahme: Loop-Bereich (jeder Durchlauf wird ein Take); fehlt bei normaler Aufnahme */
  loop?: { start: number; end: number } | null;
}

export async function takeBegin(info: TakeInfo): Promise<void> {
  const s = await store('takes', 'readwrite');
  await wrap(s.clear());
  await wrap(s.put(info, 'info'));
}

export async function takeUpdate(info: TakeInfo): Promise<void> {
  await wrap((await store('takes', 'readwrite')).put(info, 'info'));
}

export async function takeAppend(seq: number, channels: Float32Array[]): Promise<void> {
  await wrap((await store('takes', 'readwrite')).put(channels, seq));
}

export async function takeClear(): Promise<void> {
  await wrap((await store('takes', 'readwrite')).clear());
}

/** Gesicherte Aufnahme laden (Blöcke zusammengesetzt) oder null, wenn keine da ist. */
export async function takeLoad(): Promise<{ info: TakeInfo; channels: Float32Array[] } | null> {
  const s = await store('takes');
  const info = (await wrap(s.get('info'))) as TakeInfo | undefined;
  if (!info) return null;
  const keys = (await wrap(s.getAllKeys())).filter((k): k is number => typeof k === 'number').sort((a, b) => a - b);
  const blocks: Float32Array[][] = [];
  for (const k of keys) blocks.push((await wrap((await store('takes')).get(k))) as Float32Array[]);
  const n = blocks.reduce((m, b) => m + (b[0]?.length ?? 0), 0);
  const channels = Array.from({ length: info.channels }, () => new Float32Array(n));
  let o = 0;
  for (const b of blocks) {
    const len = b[0]?.length ?? 0;
    channels.forEach((ch, c) => ch.set((b[c] ?? b[0]).subarray(0, len), o));
    o += len;
  }
  return { info, channels };
}
