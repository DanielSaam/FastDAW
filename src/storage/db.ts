// Minimaler IndexedDB-Wrapper: ein Store für die Session (JSON), einer für Audiodaten.
import type { Project } from '../model';
import type { AudioData } from './backup';

const DB_NAME = 'fastdaw';
const DB_VERSION = 1;

type StoredAudio = AudioData;

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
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

export async function saveProject(p: Project): Promise<void> {
  // JSON-Roundtrip, damit -Infinity (Fader ganz unten) sauber gespeichert wird
  const data = JSON.parse(JSON.stringify(p, (_k, v) => (v === -Infinity ? -999 : v)));
  await wrap((await store('projects', 'readwrite')).put(data));
  await wrap((await store('meta', 'readwrite')).put(p.id, 'lastProject'));
}

export async function loadLastProject(): Promise<Project | null> {
  const id = await wrap((await store('meta')).get('lastProject'));
  if (!id) return null;
  const p = (await wrap((await store('projects')).get(id as string))) as Project | undefined;
  return p ?? null;
}

export async function saveAudio(id: string, buffer: AudioBuffer): Promise<void> {
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c).slice());
  await saveAudioData({ id, sampleRate: buffer.sampleRate, channels });
}

export async function saveAudioData(data: AudioData): Promise<void> {
  await wrap((await store('audio', 'readwrite')).put(data));
}

/** Löscht alle gespeicherten Projekte außer dem angegebenen. */
export async function deleteOtherProjects(keepId: string): Promise<void> {
  const s = await store('projects', 'readwrite');
  const keys = (await wrap(s.getAllKeys())) as string[];
  const s2 = await store('projects', 'readwrite');
  await Promise.all(keys.filter((k) => k !== keepId).map((k) => wrap(s2.delete(k))));
}

export async function loadAudio(id: string): Promise<AudioBuffer | null> {
  const data = (await wrap((await store('audio')).get(id))) as StoredAudio | undefined;
  return data ? toAudioBuffer(data) : null;
}

export function toAudioBuffer(data: AudioData): AudioBuffer {
  const buf = new AudioBuffer({
    length: data.channels[0].length,
    numberOfChannels: data.channels.length,
    sampleRate: data.sampleRate,
  });
  data.channels.forEach((ch, i) => buf.copyToChannel(new Float32Array(ch), i));
  return buf;
}

/** Löscht Audiodaten, die von keinem Clip mehr referenziert werden. */
export async function pruneAudio(keep: Set<string>): Promise<void> {
  const s = await store('audio', 'readwrite');
  const keys = (await wrap(s.getAllKeys())) as string[];
  const s2 = await store('audio', 'readwrite');
  await Promise.all(keys.filter((k) => !keep.has(k)).map((k) => wrap(s2.delete(k))));
}

export async function clearAll(): Promise<void> {
  for (const name of ['projects', 'audio', 'meta']) await wrap((await store(name, 'readwrite')).clear());
}
