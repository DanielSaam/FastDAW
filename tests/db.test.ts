import { beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import * as db from '../src/storage/db';
import { createProject } from '../src/model';

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Legt eine Datenbank an, wie sie bis zur Projektverwaltung aussah (v2, eine Session). */
async function createV2(project: object, audio: { id: string; sampleRate: number; channels: Float32Array[] }[]): Promise<void> {
  const req = indexedDB.open('fastdaw', 2);
  req.onupgradeneeded = () => {
    const d = req.result;
    d.createObjectStore('projects', { keyPath: 'id' });
    d.createObjectStore('audio', { keyPath: 'id' });
    d.createObjectStore('meta');
    d.createObjectStore('peaks');
  };
  const d = await wrap(req);
  const tx = d.transaction(['projects', 'audio', 'meta'], 'readwrite');
  tx.objectStore('projects').put(project);
  for (const a of audio) tx.objectStore('audio').put(a);
  tx.objectStore('meta').put((project as { id: string }).id, 'lastProject');
  await new Promise((r) => (tx.oncomplete = r));
  d.close();
}

const audio = (id: string, n: number) => ({ id, sampleRate: 48000, channels: [new Float32Array(n), new Float32Array(n)] });

function withClip(name: string, bufferId: string) {
  const p = createProject();
  p.name = name;
  p.tracks[0].clips.push({ id: 'c-' + bufferId, bufferId, name: bufferId, start: 0, offset: 0, duration: 1 });
  return p;
}

async function audioIds(): Promise<string[]> {
  const req = indexedDB.open('fastdaw');
  const d = await wrap(req);
  const keys = (await wrap(d.transaction('audio').objectStore('audio').getAllKeys())) as string[];
  d.close();
  return keys.sort();
}

beforeEach(() => {
  db.resetConnection();
  globalThis.indexedDB = new IDBFactory();
});

describe('IndexedDB mit mehreren Sessions', () => {
  it('übernimmt die bisherige einzelne Session (Migration v2 → v3)', async () => {
    const old = withClip('Alte Session', 'a1');
    await createV2(old, [audio('a1', 1000)]);
    const before = Date.now();
    const list = await db.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: old.id, name: 'Alte Session', tracks: 4, bytes: 8000 });
    expect(list[0].savedAt).toBeGreaterThanOrEqual(before);
    const loaded = await db.loadLastProject();
    expect(loaded?.id).toBe(old.id);
    expect(loaded).not.toHaveProperty('savedAt');
  });

  it('speichert mehrere Sessions und öffnet die zuletzt offene', async () => {
    const a = createProject();
    const b = createProject();
    await db.saveProject(a, { savedAt: 100 });
    await db.saveProject(b, { savedAt: 50 });
    expect((await db.loadLastProject())?.id).toBe(b.id);
    await db.setLastProject(a.id);
    expect((await db.loadLastProject())?.id).toBe(a.id);
    // Zuletzt offene gelöscht: die zuletzt gespeicherte übrige
    await db.deleteProject(a.id);
    expect((await db.loadLastProject())?.id).toBe(b.id);
    await db.renameProject(b.id, 'Umbenannt');
    const [info] = await db.listSessions();
    expect(info).toMatchObject({ name: 'Umbenannt', savedAt: 50 });
  });

  it('löscht nur Aufnahmen, die keine Session mehr benutzt', async () => {
    const a = withClip('A', 'shared');
    a.tracks[1].clips.push({ id: 'x', bufferId: 'onlyA', name: '', start: 0, offset: 0, duration: 1 });
    const b = withClip('B', 'shared');
    for (const x of [audio('shared', 10), audio('onlyA', 10), audio('orphan', 10), audio('undo', 10)]) await db.saveAudioData(x);
    await db.saveProject(a);
    await db.saveProject(b);
    await db.pruneAudio(['undo']);
    expect(await audioIds()).toEqual(['onlyA', 'shared', 'undo']);
    await db.deleteProject(a.id);
    await db.pruneAudio();
    expect(await audioIds()).toEqual(['shared']);
    const [info] = await db.listSessions();
    // 2 Kanäle × 10 Samples × 3 Bytes (24 Bit)
    expect(info.bytes).toBe(60);
  });
});
